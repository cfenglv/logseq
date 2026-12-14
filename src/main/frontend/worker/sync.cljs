(ns frontend.worker.sync
  "Sync client"
  (:require
   [frontend.common.thread-api :as thread-api]
   [frontend.worker.platform :as platform]
   [frontend.worker.repair-commit-fence :as repair-commit-fence]
   [frontend.worker.shared-service :as shared-service]
   [frontend.worker.state :as worker-state]
   [frontend.worker.sync.apply-txs :as sync-apply]
   [frontend.worker.sync.assets :as sync-assets]
   [frontend.worker.sync.auth :as sync-auth]
   [frontend.worker.sync.client-op :as client-op]
   [frontend.worker.sync.crypt :as sync-crypt]
   [frontend.worker.sync.download :as sync-download]
   [frontend.worker.sync.handle-message :as sync-handle-message]
   [frontend.worker.sync.presence :as sync-presence]
   [frontend.worker.sync.transport :as sync-transport]
   [frontend.worker.sync.upload :as sync-upload]
   [frontend.worker.sync.user-navigation :as navigation-sync]
   [frontend.worker.sync.util :as sync-util]
   [lambdaisland.glogi :as log]
   [logseq.common.util :as common-util]
   [logseq.db :as ldb]
   [logseq.db-sync.checksum :as sync-checksum]
   [promesa.core :as p]
   [logseq.common.config :as common-config]))

(def ^:private reconnect-base-delay-ms 1000)
(def ^:private reconnect-max-delay-ms 30000)
(def ^:private reconnect-jitter-ms 250)
(def ^:private ws-stale-kill-interval-ms 60000)
(def ^:private ws-stale-timeout-ms 600000)
(def ^:private catch-up-pull-check-interval-ms 2000)
(def fail-fast sync-util/fail-fast)

(defonce *repo->latest-remote-tx sync-apply/*repo->latest-remote-tx)
(defonce *repo->latest-remote-checksum sync-apply/*repo->latest-remote-checksum)
(defonce *start-inflight-target (atom nil))
(defonce ^:private *catch-up-pull-timer (atom nil))

(defn- current-client
  [repo]
  (sync-presence/current-client worker-state/*db-sync-client repo))

(defn status
  [repo]
  (sync-presence/sync-counts
   {:get-datascript-conn worker-state/get-datascript-conn
    :get-client-ops-conn worker-state/get-client-ops-conn
    :get-pending-local-tx-count client-op/get-pending-local-tx-count
    :get-unpushed-asset-ops-count client-op/get-unpushed-asset-ops-count
    :get-missing-asset-upload-files sync-assets/get-missing-asset-upload-files
    :get-local-tx client-op/get-local-tx
    :get-local-checksum client-op/get-local-checksum
    :get-graph-uuid client-op/get-graph-uuid
    :latest-remote-tx @*repo->latest-remote-tx
    :latest-remote-checksum @*repo->latest-remote-checksum}
   repo))

(defn- graph-remote?
  "True when the graph syncs: upload and download set
  `:logseq.kv/graph-remote?`, and nothing unsets it."
  [db]
  (true? (some-> db (ldb/get-key-value :logseq.kv/graph-remote?))))
(defn- repair-client-current?
  [repo client socket graph-id]
  (and client socket
       (identical? client (current-client repo))
       (identical? socket (:ws client))
       (= graph-id (sync-util/get-graph-id repo))
       (sync-transport/ws-open? socket)))

(defn- request-repair-pull!
  [repo graph-id result]
  (when (= 1 (:rename-count result))
    ;; A reconnect may have delivered hello before the replacement was ready.
    (let [client (current-client repo)]
      (when (and (= graph-id (:graph-id client))
                 (repair-client-current? repo client (:ws client) graph-id))
        (sync-apply/enqueue-flush-pending! repo client)
        (sync-handle-message/request-pull! client (client-op/get-local-tx repo))))))

(defn <request-repair!
  "Explicitly rebuild a settled local projection using the existing repair owner."
  [repo]
  (let [conn (worker-state/get-datascript-conn repo)
        client (current-client repo)
        socket (:ws client)
        graph-id (:graph-id client)]
    (if-not (and conn (repair-client-current? repo client socket graph-id))
      (p/resolved {:claimed? false :reason :inactive-context})
      (let [before (client-op/read-repair-local-observation repo)]
        (p/let [local-checksum (sync-checksum/<recompute-checksum @conn)
                diagnostics (sync-util/fetch-json
                             (str (sync-auth/http-base-url @worker-state/*db-sync-config)
                                  "/sync/" graph-id "/checksum/diagnostics?proof-only=true")
                             {:method "GET"} {:response-schema :sync/checksum-diagnostics})]
          (if-not (and (identical? conn (worker-state/get-datascript-conn repo))
                       (repair-client-current? repo client socket graph-id))
            {:claimed? false :reason :context-changed}
            (let [after (client-op/read-repair-local-observation repo)]
              (cond
                (not (and (= before after)
                          (= (:t diagnostics) (:remote-t after)
                             (get @*repo->latest-remote-tx repo))
                          (zero? (:pending-count after))
                          (empty? @(:inflight client))))
                {:claimed? false :reason :not-converged}

                (not= (:legacy-anchor diagnostics) (:server-recomputed-checksum diagnostics))
                (fail-fast :db-sync/server-checksum-drift {:repo repo})

                :else
                (let [basis {:remote-t (:t diagnostics)
                             :server-checkpoint-identity (:server-checkpoint-identity diagnostics)
                             :journal-high-water (:journal-high-water after)
                             :checksum-basis {:version 1 :legacy-checksum local-checksum
                                              :server-recomputed-checksum (:server-recomputed-checksum diagnostics)
                                              :server-t (:t diagnostics) :legacy-anchor (:legacy-anchor diagnostics)
                                              :metadata-proof (:metadata-proof diagnostics)}}
                      claim-f (get @thread-api/*thread-apis :thread-api/db-sync-claim-repair)
                      claim (claim-f repo graph-id basis)]
                  ;; Release the request fence before the runner commits its replacement.
                  (when (:claimed? claim)
                    (-> (sync-download/<run-repair-operation! repo (:operation claim))
                        (p/then #(request-repair-pull! repo graph-id %))
                        (p/catch (fn [error]
                                   (log/error :db-sync/repair-run-failed {:repo repo :error error})))))
                  claim)))))))))

(defn update-local-sync-checksum!
  "Keeps the stored checksum current on a graph that syncs. A graph that does
  not sync keeps none: the checksum is only compared with the sync server's,
  and the upload recomputes it before it sends the snapshot. The transaction
  that makes a graph remote starts from a full recompute, since the stored
  value may predate edits made while the graph was local."
  [repo {:keys [db-before db-after] :as tx-report}]
  (when (and (worker-state/get-client-ops-conn repo)
             (graph-remote? db-after))
    (let [current-checksum (when (graph-remote? db-before)
                             (client-op/get-local-checksum repo))
          new-checksum (sync-checksum/update-checksum current-checksum tx-report)]
      (when (and (exists? js/process)
                 (= "1" (aget (.-env js/process) "LOGSEQ_CHECKSUM_ASSERT")))
        (let [recomputed-checksum (sync-checksum/recompute-checksum (:db-after tx-report))]
          (when-not (= new-checksum recomputed-checksum)
            (let [{:keys [tx-meta tx-data]} tx-report]
              (log/error :db-sync/checksum-incremental-drift
                         {:repo repo
                          :current-checksum current-checksum
                          :incremental-checksum new-checksum
                          :recomputed-checksum recomputed-checksum
                          :tx-meta tx-meta
                          :tx-count (count tx-data)
                          :tx-sample (take 30 tx-data)})
              (throw (ex-info "Incremental checksum drift"
                              {:repo repo
                               :current-checksum current-checksum
                               :incremental-checksum new-checksum
                               :recomputed-checksum recomputed-checksum
                               :tx-meta tx-meta
                               :tx-count (count tx-data)}))))))
      (client-op/update-local-checksum repo new-checksum (:max-tx (:db-after tx-report))))))

(defn reconcile-local-checksum!
  "Heals a checksum left stale when a commit's checksum write never landed: the
  checksum is stored post-commit in the client-ops sqlite file, separate from
  the graph store, so process death between the two writes drops it. The stored
  covered commit is compared with the reopened db's :max-tx; a mismatch means
  commits were missed and the checksum is recomputed. A graph that does not
  sync keeps no checksum, so nothing is healed on it."
  [repo conn]
  (when (and (worker-state/get-client-ops-conn repo)
             (graph-remote? @conn))
    (let [checksum (client-op/get-local-checksum repo)
          covered-tx (client-op/get-local-checksum-covered-tx repo)
          current-tx (:max-tx @conn)]
      (when (and checksum (not= covered-tx current-tx))
        (let [recomputed (sync-checksum/recompute-checksum @conn)]
          (when-not (= checksum recomputed)
            (log/info :db-sync/checksum-healed-on-open {:repo repo
                                                      :stored-checksum checksum
                                                      :recomputed-checksum recomputed
                                                      :covered-tx covered-tx
                                                      :current-tx current-tx}))
          (client-op/update-local-checksum repo recomputed current-tx))))))

(defn- broadcast-rtc-state!
  [client]
  (when client
    (shared-service/broadcast-to-clients!
     :rtc-sync-state
     (sync-presence/rtc-state-payload status client))))

(defn- set-ws-state!
  [client ws-state]
  (sync-presence/set-ws-state! broadcast-rtc-state! client ws-state))

(defn- update-online-users!
  [client users]
  (sync-presence/update-online-users! broadcast-rtc-state! client users))

(defn- clear-inflight!
  [client]
  (when-let [*inflight (:inflight client)]
    (reset! *inflight [])))

(defn- ws-base-url
  []
  (sync-auth/ws-base-url @worker-state/*db-sync-config))

(def auth-token sync-util/auth-token)

(def id-token-expired? sync-auth/id-token-expired?)

(def <resolve-ws-token sync-auth/<resolve-ws-token)

(defn- ensure-client-graph-uuid!
  [repo graph-id]
  (when (seq graph-id)
    (client-op/update-graph-uuid repo graph-id)))

(defn- client-op-ready?
  [repo]
  (and (some? (worker-state/get-client-ops-conn repo))
       (integer? (client-op/get-local-tx repo))))

(defn- reconnect-delay-ms
  [attempt]
  (sync-transport/reconnect-delay-ms
   attempt
   {:base-delay-ms reconnect-base-delay-ms
    :max-delay-ms reconnect-max-delay-ms
    :jitter-ms reconnect-jitter-ms}))

(defn- clear-reconnect-timer!
  [reconnect]
  (when-let [timer (:timer @reconnect)]
    (js/clearTimeout timer)
    (swap! reconnect assoc :timer nil)))

(defn- reset-reconnect!
  [client]
  (when-let [reconnect (:reconnect client)]
    (clear-reconnect-timer! reconnect)
    (swap! reconnect assoc :attempt 0)))

(defn- clear-stale-ws-loop-timer!
  [client]
  (when-let [*timer (:stale-kill-timer client)]
    (when-let [timer @*timer]
      (js/clearInterval timer)
      (reset! *timer nil))))

(defn- touch-last-ws-message!
  [client]
  (when-let [*ts (:last-ws-message-ts client)]
    (reset! *ts (common-util/time-ms))))

(defn- ready-state
  [ws]
  (sync-transport/ready-state ws))

(defn- ws-open?
  [ws]
  (sync-transport/ws-open? ws))

(defn- send!
  [ws message]
  (sync-transport/send! sync-transport/coerce-ws-client-message ws message))

(defn- enqueue-receive-message!
  [client task]
  (if-let [queue (:receive-queue client)]
    (swap! queue
           (fn [prev]
             (-> (or prev (p/resolved nil))
                 ;; Keep queue alive even if one message handler fails.
                 (p/catch (fn [_] nil))
                 (p/then (fn [_]
                           (repair-commit-fence/<with-repo-call!
                            (:repo client) task)))
                 (p/catch (fn [error]
                            (sync-util/set-last-sync-error! client error)
                            (log/error :db-sync/ws-handle-message-failed
                                       {:repo (:repo client)
                                        :error error}))))))
    (repair-commit-fence/<with-repo-call! (:repo client) task)))

(defn update-presence!
  [editing-block-uuid]
  (when-let [client @worker-state/*db-sync-client]
    (when-let [ws (:ws client)]
      (send! ws {:type "presence"
                 :editing-block-uuid editing-block-uuid}))))

(defn refresh-profile!
  [context repo]
  (let [client @worker-state/*db-sync-client
        ws (:ws client)]
    (boolean
     (when (and (= context (:user-profile/context client)) (= repo (:repo client))
                ws (sync-transport/ws-open? ws))
       (send! ws {:type "profile/refresh"})
       true))))

(defn- ensure-client-state!
  [repo]
  {:repo repo
   :send-queue (atom (p/resolved nil))
   :receive-queue (atom (p/resolved nil))
   :asset-queue (atom (p/resolved nil))
   :pending-pull-since (atom nil)
   :inflight (atom [])
   :upload-request (atom nil)
   :last-sync-error (atom nil)
   :reconnect (atom {:attempt 0 :timer nil})
   :stale-kill-timer (atom nil)
   :last-ws-message-ts (atom (common-util/time-ms))
   :online-users (atom [])
   :server-capabilities (atom #{})
   :ws-state (atom :closed)})

(declare connect! <connect-attempt! schedule-reconnect!)

(defn- handle-private-connect-error! [repo client url error]
  (when (navigation-sync/active-client? client)
    (sync-util/set-last-sync-error! client error)
    (if (navigation-sync/retryable-error? error)
      (schedule-reconnect! repo client url :connect-failed)
      (shared-service/broadcast-to-clients! :notification
                                            [nil :warning true "user-navigation-online" 0
                                             {:i18n-key :sync.navigation/online-error}]))))

(defn- schedule-reconnect!
  [repo client url reason]
  (when-let [reconnect (:reconnect client)]
    (let [{:keys [attempt timer]} @reconnect]
      (when (nil? timer)
        (let [delay (reconnect-delay-ms attempt)
              timeout-id (js/setTimeout
                          (fn []
                            (log/info :db-sync/ws-reconnect {:repo repo
                                                             :db-sync-client-exists? (some? @worker-state/*db-sync-client)})
                            (swap! reconnect assoc :timer nil)
                            (when-let [current @worker-state/*db-sync-client]
                              (when (and (= (:repo current) repo)
                                         (= (:graph-id current) (:graph-id client)))
                                (-> (<connect-attempt! repo current url)
                                    (p/catch (fn [error]
                                               (if (navigation-sync/private-client? current)
                                                 (handle-private-connect-error! repo current url error)
                                                 (do
                                                   (log/error :db-sync/ws-reconnect-failed {:repo repo :error error})
                                                   (schedule-reconnect! repo current url :connect-failed)))))))))
                          delay)]
          (swap! reconnect assoc :timer timeout-id :attempt (inc attempt))
          (log/info :db-sync/ws-reconnect-scheduled
                    {:repo repo :delay delay :attempt attempt :reason reason}))))))

(defn- attach-ws-handlers!
  [repo client ws url]
  (set! (.-onmessage ws)
        (fn [event]
          (touch-last-ws-message! client)
          (enqueue-receive-message! client
                                    (fn []
                                      (sync-handle-message/handle-message! repo client (.-data event))))))
  (set! (.-onerror ws) (fn [error] (log/error :db-sync/ws-error error)))
  (set! (.-onclose ws)
        (fn [_]
          (log/info :db-sync/ws-closed {:repo repo})
          (clear-stale-ws-loop-timer! client)
          (clear-inflight! client)
          (update-online-users! client [])
          (set-ws-state! client :closed)
          (schedule-reconnect! repo client url :close))))

(defn- detach-ws-handlers!
  [ws]
  (set! (.-onopen ws) nil)
  (set! (.-onmessage ws) nil)
  (set! (.-onerror ws) nil)
  (set! (.-onclose ws) nil))

(defn- close-stale-ws-loop
  [client ws url]
  (let [repo (:repo client)
        graph-id (:graph-id client)]
    (clear-stale-ws-loop-timer! client)
    (when-let [*timer (:stale-kill-timer client)]
      (let [timer (js/setInterval
                   (fn []
                     (when-let [current @worker-state/*db-sync-client]
                       (when (and (= repo (:repo current))
                                  (= graph-id (:graph-id current))
                                  (identical? ws (:ws current)))
                         (cond
                           (ws-open? ws)
                           (let [now (common-util/time-ms)
                                 last-ts (or (some-> (:last-ws-message-ts current) deref) now)
                                 stale-ms (- now last-ts)]
                             (when (>= stale-ms ws-stale-timeout-ms)
                               (log/warn :db-sync/ws-stale-timeout {:repo repo :stale-ms stale-ms})
                               (try (.close ws) (catch :default _ nil))))

                           (contains? #{2 3} (ready-state ws))
                           (do
                             (log/warn :db-sync/ws-stale-closed {:repo repo :ready-state (ready-state ws)})
                             (clear-stale-ws-loop-timer! current)
                             (clear-inflight! current)
                             (update-online-users! current [])
                             (set-ws-state! current :closed)
                             (schedule-reconnect! repo current url :stale-closed))))))
                   ws-stale-kill-interval-ms)]
        (reset! *timer timer))))
  client)

(defn- stop-client!
  [client]
  (clear-stale-ws-loop-timer! client)
  (sync-apply/clear-upload-response-timeout! client)
  (when-let [reconnect (:reconnect client)]
    (clear-reconnect-timer! reconnect))
  (when-let [ws (:ws client)]
    (detach-ws-handlers! ws)
    (update-online-users! client [])
    (set-ws-state! client :closed)
    (try (.close ws) (catch :default _ nil))))

(defn- active-client-for?
  [client repo graph-id]
  (when (and client (= repo (:repo client)) (= graph-id (:graph-id client)))
    (let [ws (:ws client)
          ws-ready-state (when ws (ready-state ws))]
      (contains? #{0 1} ws-ready-state))))

(defn- connect!
  [repo client url token]
  (when (:ws client)
    (stop-client! client))
  (log/info :db-sync/connect! {:repo repo
                               :token-exists? (some? (or token (auth-token)))})
  (when-let [token' (or token (auth-token))]
    (let [ws (platform/websocket-connect (platform/current) (sync-transport/append-token url token'))
          updated (assoc client :ws ws
                                :user-profile/context [(sync-auth/http-base-url @worker-state/*db-sync-config)
                                                       (sync-auth/get-user-uuid token')])]
      (attach-ws-handlers! repo updated ws url)
      (set! (.-onopen ws)
            (fn [_]
              (reset-reconnect! updated)
              (touch-last-ws-message! updated)
              (set-ws-state! updated :open)
              (sync-util/clear-last-sync-error! updated)
              (send! ws {:type "hello" :client repo})
              (sync-assets/enqueue-asset-sync!
               repo updated
               {:enqueue-asset-task-f sync-assets/enqueue-asset-task!
                :current-client-f current-client
                :broadcast-rtc-state!-f broadcast-rtc-state!
                :fail-fast-f fail-fast})))
      (close-stale-ws-loop updated ws url))))

(declare clear-catch-up-pull-timer!)

(defn- <connect-attempt!
  [repo client url]
  (p/let [token (<resolve-ws-token)
          private? (navigation-sync/private-client? client)
          _ (when private? (navigation-sync/assert-active! client))
          _ (when (identical? client @worker-state/*db-sync-client)
              (if private?
                (navigation-sync/<initialize! client token)
                (sync-crypt/<adopt-graph-key-if-authorized! repo (:graph-id client))))]
    ;; Stop or a graph switch can supersede this attempt while awaiting keys.
    (when (identical? client @worker-state/*db-sync-client)
      (when private? (navigation-sync/assert-active! client))
      (reset! worker-state/*db-sync-client (connect! repo client url token)))))

(defn initialize-private-navigation!
  "A new live scope uses the same init promise; offline recovery owns no new timer."
  [repo]
  (when-let [client (current-client repo)]
    (when (and (navigation-sync/private-client? client) (ws-open? (:ws client)))
      (-> (p/let [token (<resolve-ws-token)]
            (navigation-sync/assert-active! client)
            (navigation-sync/<initialize! client token))
          (p/catch (fn [error]
                     (when (navigation-sync/active-client? client)
                       (detach-ws-handlers! (:ws client))
                       (.close (:ws client))
                       (set-ws-state! client :closed)
                       (clear-inflight! client)
                       (handle-private-connect-error! repo client
                                                      (sync-transport/format-ws-url (ws-base-url) (:graph-id client)) error))))))))

(defn- stop-current-client!
  []
  (when-let [client @worker-state/*db-sync-client]
    (stop-client! client)
    (reset! worker-state/*db-sync-client nil))
  (clear-catch-up-pull-timer!))

(defn stop!
  []
  (reset! *start-inflight-target nil)
  (stop-current-client!)
  (p/resolved nil))

(declare list-remote-graphs!)

(defn- <resolve-start-graph-id
  [repo]
  (if-let [graph-id (sync-util/get-graph-id repo)]
    (p/resolved graph-id)
    (let [target-graph-name (some-> repo common-config/strip-leading-db-version-prefix)]
      (if-not (seq target-graph-name)
        (p/resolved nil)
        (p/let [remote-graphs (list-remote-graphs!)
                remote-graph-id (some (fn [{:keys [graph-name graph-id]}]
                                        (when (= target-graph-name graph-name)
                                          graph-id))
                                      remote-graphs)]
          (when (seq remote-graph-id)
            (ensure-client-graph-uuid! repo remote-graph-id)
            remote-graph-id))))))

(defn- defer-repair-resume!
  [repo]
  ;; db-sync-start itself is a fenced thread-api call. Resume on the next turn
  ;; so that call can release before a repair commit enters the same fence.
  (let [graph-id (sync-util/get-graph-id repo)]
    (-> (p/delay 0)
        (p/then #(sync-download/<resume-repair-operation! repo))
        (p/then #(request-repair-pull! repo graph-id %))
        (p/catch
         (fn [error]
           (log/error :db-sync/repair-resume-failed
                      {:repo repo :error error})))))
  nil)

(defn- catch-up-pull-due?
  [repo client]
  (let [remote-tx (get @*repo->latest-remote-tx repo)
        *pending (:pending-pull-since client)]
    (and (some? *pending)
         (integer? remote-tx)
         (not (sync-download/repair-staging-in-progress?
               repo (:graph-id client)))
         (let [pending @*pending
               sent-at (when (map? pending) (:sent-at pending))
               now (common-util/time-ms)]
           (or (nil? sent-at)
               (>= (- now sent-at) sync-util/catch-up-pull-interval-ms)))
         (let [local-tx (client-op/get-local-tx repo)]
           (and (integer? local-tx) (< local-tx remote-tx))))))

(defn- catch-up-pull-check!
  []
  (when-let [client @worker-state/*db-sync-client]
    (when-let [repo (:repo client)]
      (when (catch-up-pull-due? repo client)
        (sync-handle-message/request-pull!
         client (client-op/get-local-tx repo))))))

(defn- clear-catch-up-pull-timer!
  []
  (when-let [timer @*catch-up-pull-timer]
    (js/clearInterval timer)
    (reset! *catch-up-pull-timer nil)))

(defn- ensure-catch-up-pull-timer!
  []
  (when (nil? @*catch-up-pull-timer)
    (reset! *catch-up-pull-timer
            (js/setInterval catch-up-pull-check!
                            catch-up-pull-check-interval-ms))))

(defn- <start-client!
  [repo base graph-id]
  (stop-current-client!)
  (let [client (ensure-client-state! repo)
        url (sync-transport/format-ws-url base graph-id)
        _ (ensure-client-graph-uuid! repo graph-id)
        navigation-context @worker-state/*user-navigation-context
        private? (= repo (:repo navigation-context))
        connected (cond-> (assoc client :graph-id graph-id)
                    private? (assoc :user-navigation/context (:identity navigation-context)))]
    (reset! worker-state/*db-sync-client connected)
    (p/let [active (-> (<connect-attempt! repo connected url)
                       (p/catch (fn [error]
                                  (if private?
                                    (handle-private-connect-error! repo connected url error)
                                    (throw error)))))]
      (when (and active (identical? active @worker-state/*db-sync-client))
        (when (or (not private?)
                  (and (navigation-sync/active-client? connected) (:ws active)))
          (ensure-catch-up-pull-timer!))
        (when-not private? (defer-repair-resume! repo)))
      nil)))

(defn start!
  [repo]
  (let [base (ws-base-url)
        graph-id (sync-util/get-graph-id repo)
        start-target [repo graph-id]]
    (cond
      (not (and (string? base) (seq base)))
      (do
        (log/info :db-sync/start-skipped {:repo repo :graph-id graph-id :base base})
        (p/resolved nil))

      (= start-target @*start-inflight-target)
      (p/resolved nil)

      :else
      (do
        ;; Equal targets coalesce. Only this attempt may start or clear itself after a stop.
        (reset! *start-inflight-target start-target)
        (->
         (p/let [graph-id (<resolve-start-graph-id repo)]
           (let [current @worker-state/*db-sync-client]
             (cond
               (not (identical? start-target @*start-inflight-target))
               nil

               (not (seq graph-id))
               (do
                 (log/info :db-sync/start-skipped {:repo repo :graph-id graph-id :base base})
                 (p/resolved nil))

               (not (client-op-ready? repo))
               (do
                 (log/info :db-sync/start-skipped {:repo repo :graph-id graph-id :base base :reason :client-op-not-ready})
                 (p/resolved nil))

               (active-client-for? current repo graph-id)
               (do
                 (broadcast-rtc-state! current)
                 (sync-apply/enqueue-flush-pending! repo current)
                 (when (catch-up-pull-due? repo current)
                   (sync-handle-message/request-pull!
                    current (client-op/get-local-tx repo)))
                 (p/resolved nil))

               :else
               (<start-client! repo base graph-id))))
         (p/finally
          (fn []
            (when (identical? start-target @*start-inflight-target)
              (reset! *start-inflight-target nil)))))))))

(defn enqueue-local-tx!
  [repo tx-report]
  (sync-apply/enqueue-local-tx! repo tx-report))

(defn handle-local-tx!
  [repo tx-report]
  (sync-apply/handle-local-tx! repo tx-report))

(defn request-asset-download!
  [repo asset-uuid & options]
  (apply sync-apply/request-asset-download! repo asset-uuid options))

(defn download-missing-assets!
  [repo graph-id]
  (sync-assets/download-missing-remote-assets! repo graph-id))

(defn retry-asset-upload!
  [repo]
  (when-let [client (current-client repo)]
    (sync-assets/enqueue-asset-sync!
     repo client
     {:enqueue-asset-task-f sync-assets/enqueue-asset-task!
      :current-client-f current-client
      :broadcast-rtc-state!-f broadcast-rtc-state!
      :fail-fast-f fail-fast}))
  (p/resolved nil))

(defn rehydrate-large-titles-from-db!
  [repo graph-id]
  (sync-apply/rehydrate-large-titles-from-db! repo graph-id))

(defn upload-graph!
  [repo & [opts]]
  (sync-upload/upload-graph! repo opts))

(defn create-remote-graph!
  [repo opts]
  (sync-upload/create-remote-graph! repo opts))

(def list-remote-graphs! sync-upload/list-remote-graphs!)

(defn stop-upload!
  [repo]
  (sync-apply/set-upload-stopped! repo true))

(defn resume-upload!
  [repo]
  (sync-apply/set-upload-stopped! repo false))

(defn upload-stopped?
  [repo]
  (sync-apply/upload-stopped? repo))
