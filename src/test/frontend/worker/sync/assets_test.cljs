(ns frontend.worker.sync.assets-test
  (:require [cljs.test :refer [async deftest is]]
            [datascript.core :as d]
            [frontend.common.crypt :as crypt]
            [frontend.worker.platform :as platform]
            [frontend.worker.shared-service :as shared-service]
            [frontend.worker.state :as worker-state]
            [frontend.worker.sync :as db-sync]
            [frontend.worker.sync.assets :as sync-assets]
            [frontend.worker.sync.auth :as sync-auth]
            [frontend.worker.sync.client-op :as client-op]
            [frontend.worker.sync.presence :as sync-presence]
            [logseq.db :as ldb]
            [logseq.db.frontend.asset :as db-asset]
            [logseq.db.frontend.schema :as db-schema]
            [promesa.core :as p]))

(defn- mock-headers
  [header-map]
  (let [headers (js/Headers.)]
    (doseq [[k v] header-map]
      (when (some? v)
        (.set headers k (str v))))
    headers))

(defn- mock-ok-download-response
  [{:keys [content-length content-encoding decoded-size]}]
  (let [body (js/ArrayBuffer. decoded-size)]
    #js {:ok true
         :status 200
         :headers (mock-headers (cond-> {}
                                  (some? content-length) (assoc "content-length" content-length)
                                  (some? content-encoding) (assoc "content-encoding" content-encoding)))
         :arrayBuffer (fn [] (p/resolved body))}))

(defn- asset-progress-events
  [broadcasts asset-id]
  (keep (fn [[event payload]]
          (when (and (= :rtc-asset-upload-download-progress event)
                     (= asset-id (:asset-id payload)))
            (:progress payload)))
        broadcasts))

(defn- latest-asset-progress
  [broadcasts asset-id]
  (last (asset-progress-events broadcasts asset-id)))

(defn- transfer-active?
  "Same active-transfer rule as frontend.components.rtc.indicator/asset-transfer-counts."
  [{:keys [direction loaded total]}]
  (and (contains? #{:upload :download} direction)
       (number? loaded)
       (number? total)
       (not= loaded total)))

(defn- download-remote-asset-progress!
  [{:keys [content-length content-encoding decoded-size write-error]}]
  (let [repo "asset-download-progress-repo"
        graph-id "graph-1"
        asset-uuid (random-uuid)
        asset-id (str asset-uuid)
        broadcasts (atom [])
        writes (atom [])
        original-fetch js/fetch
        db-sync-config @worker-state/*db-sync-config
        result (fn [ok error]
                 {:ok ok
                  :error error
                  :asset-id asset-id
                  :progress (latest-asset-progress @broadcasts asset-id)
                  :progress-events (vec (asset-progress-events @broadcasts asset-id))
                  :writes @writes})]
    (reset! worker-state/*db-sync-config
            {:http-base "https://sync.example.test"})
    (set! js/fetch
          (fn [_url _opts]
            (p/resolved (mock-ok-download-response
                         {:content-length content-length
                          :content-encoding content-encoding
                          :decoded-size decoded-size}))))
    (-> (p/with-redefs [sync-auth/<resolve-ws-token
                        (fn [] (p/resolved "synthetic-progress-token"))
                        sync-assets/graph-aes-key
                        (fn [_repo _graph-id _fail-fast-f]
                          (p/resolved nil))
                        platform/current
                        (fn [] {})
                        platform/asset-write-bytes!
                        (fn [_platform repo' file-name payload]
                          (if write-error
                            (p/rejected write-error)
                            (do
                              (swap! writes conj {:repo repo'
                                                  :file-name file-name
                                                  :byte-length (.-byteLength payload)})
                              (p/resolved nil))))
                        shared-service/broadcast-to-clients!
                        (fn [event payload]
                          (swap! broadcasts conj [event payload]))]
          (sync-assets/download-remote-asset!
           repo graph-id asset-uuid "png"))
        (p/then (fn [_] (result true nil)))
        (p/catch (fn [error] (result false error)))
        (p/finally
          (fn []
            (set! js/fetch original-fetch)
            (reset! worker-state/*db-sync-config db-sync-config))))))

(defn- asset-conn
  [asset-uuid]
  (let [conn (d/create-conn db-schema/schema)]
    (ldb/transact! conn [{:block/uuid asset-uuid
                          :logseq.property.asset/type "png"
                          :logseq.property.asset/checksum "sha-256-value"
                          :logseq.property.asset/remote-metadata {:checksum "sha-256-value"
                                                                  :type "png"}}])
    conn))

(defn- execute-enqueued-asset-task!
  [task]
  (if (fn? task)
    (task)
    (p/resolved nil)))

(deftest download-refreshes-expired-token-before-http-test
  (async done
    (let [repo "synthetic-expired-download"
          asset-uuid (random-uuid)
          token (fn [exp] (str "header." (js/btoa (js/JSON.stringify #js {:exp exp})) ".signature"))
          fresh-token (token (+ (quot (js/Date.now) 1000) 3600))
          refreshes (atom 0)
          headers (atom [])
          writes (atom 0)]
      (-> (p/with-redefs
            [worker-state/*state (atom {:auth/id-token (token 1)
                                       :auth/refresh-token "synthetic-refresh"
                                       :auth/oauth-token-url "http://127.0.0.1:1/oauth2/token"
                                       :auth/oauth-client-id "synthetic-client"})
             worker-state/*db-sync-config (atom {:http-base "http://127.0.0.1:1"})
             platform/current (constantly {:env {:runtime :node :owner-source :electron}})
             sync-assets/graph-aes-key (fn [& _] (p/resolved nil))
             js/fetch (fn [url options]
                        (if (= url "http://127.0.0.1:1/oauth2/token")
                          (do (swap! refreshes inc)
                              (p/resolved #js {:ok true
                                               :text #(p/resolved (js/JSON.stringify #js {:id_token fresh-token}))}))
                          (do (swap! headers conj (aget options "headers" "authorization"))
                              (p/resolved #js {:ok true :status 200
                                               :headers #js {:get (constantly "4")}
                                               :arrayBuffer #(p/resolved (.-buffer (js/Uint8Array. #js [37 80 68 70])))}))))
             platform/asset-write-bytes! (fn [& _] (swap! writes inc) (p/resolved nil))
             shared-service/broadcast-to-clients! (fn [& _] nil)]
            (p/let [_ (sync-assets/download-remote-asset! repo "synthetic-graph" asset-uuid "pdf")
                    _ (sync-assets/download-remote-asset! repo "synthetic-graph" asset-uuid "pdf")]
              (is (= 1 @refreshes))
              (is (= (repeat 2 (str "Bearer " fresh-token)) @headers))
              (is (= 2 @writes))))
          (p/catch (fn [error] (is false (str error))))
          (p/finally done)))))

(deftest download-auth-preparation-failure-stops-http-test
  (async done
    (let [requests (atom 0)]
      (-> (p/with-redefs
            [worker-state/*db-sync-config (atom {:http-base "http://127.0.0.1:1"})
             sync-auth/<resolve-ws-token (fn [] (p/rejected (ex-info "synthetic refresh failure"
                                                                   {:code :auth-refresh-failed :status 401})))
             js/fetch (fn [& _] (swap! requests inc) (p/rejected (js/Error. "unexpected HTTP")))]
            (p/let [error (-> (sync-assets/download-remote-asset! "synthetic-refresh-failure"
                                                                  "synthetic-graph" (random-uuid) "pdf")
                             (p/catch ex-data))]
              (is (= :asset-download-auth-failed (:code error)))
              (is (nil? (:status error)))
              (is (zero? @requests))))
          (p/catch (fn [error] (is false (str error))))
          (p/finally done)))))

(deftest request-asset-download-skips-existing-local-asset-test
  (async done
         (let [repo "asset-download-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               conn (asset-conn asset-uuid)
               download-calls (atom [])
               asset-stat-calls (atom [])
               enqueued-task (atom nil)
               broadcast-calls (atom [])]
           (-> (p/with-redefs [worker-state/get-datascript-conn (fn [_repo]
                                                                  conn)
                               platform/current (fn [] {})
                               platform/asset-stat (fn [_platform repo' file-name]
                                                     (swap! asset-stat-calls conj [repo' file-name])
                                                     (p/resolved {:size 10}))
                               sync-assets/download-remote-asset! (fn [& args]
                                                                    (swap! download-calls conj args)
                                                                    (p/resolved nil))]
                 (sync-assets/request-asset-download!
                  repo
                  asset-uuid
                  {:current-client-f (fn [_repo]
                                       {:graph-id graph-id})
                   :enqueue-asset-task-f (fn [_client task]
                                           (reset! enqueued-task task)
                                           (execute-enqueued-asset-task! task))
                   :broadcast-rtc-state!-f (fn [& args]
                                             (swap! broadcast-calls conj args))}))
               (p/then (fn [_]
                         (is (= [[repo (str asset-uuid ".png")]] @asset-stat-calls))
                         (is (fn? @enqueued-task))
                         (is (= [] @download-calls))
                         (is (= [] @broadcast-calls))
                         (p/with-redefs [worker-state/get-datascript-conn (fn [_repo] conn)
                                          platform/current (fn [] {})
                                          platform/asset-stat (fn [& _args] (p/resolved {:size 10}))
                                          sync-assets/download-remote-asset!
                                          (fn [& args]
                                            (swap! download-calls conj args)
                                            (p/resolved nil))]
                           (sync-assets/request-asset-download!
                            repo asset-uuid
                            {:replace-existing? true
                             :current-client-f (fn [_repo] {:graph-id graph-id})
                             :enqueue-asset-task-f (fn [_client task]
                                                    (execute-enqueued-asset-task! task))
                             :broadcast-rtc-state!-f (fn [& args]
                                                       (swap! broadcast-calls conj args))}))))
               (p/then (fn [_]
                         (is (= [[repo graph-id asset-uuid "png"]] @download-calls))
                         (is (= 1 (count @broadcast-calls)))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))

(deftest request-asset-download-downloads-missing-local-asset-test
  (async done
         (let [repo "asset-download-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               conn (asset-conn asset-uuid)
               download-calls (atom [])
               asset-stat-calls (atom [])
               broadcast-calls (atom [])]
           (-> (p/with-redefs [worker-state/get-datascript-conn (fn [_repo]
                                                                  conn)
                               platform/current (fn [] {})
                               platform/asset-stat (fn [_platform repo' file-name]
                                                     (swap! asset-stat-calls conj [repo' file-name])
                                                     (p/resolved nil))
                               sync-assets/download-remote-asset! (fn [& args]
                                                                    (swap! download-calls conj args)
                                                                    (p/resolved nil))]
                 (sync-assets/request-asset-download!
                  repo
                  asset-uuid
                  {:current-client-f (fn [_repo]
                                       {:graph-id graph-id})
                   :enqueue-asset-task-f (fn [_client task]
                                           (execute-enqueued-asset-task! task))
                   :broadcast-rtc-state!-f (fn [& args]
                                             (swap! broadcast-calls conj args))}))
               (p/then (fn [_]
                         (is (= [[repo (str asset-uuid ".png")]] @asset-stat-calls))
                         (is (= [[repo graph-id asset-uuid "png"]] @download-calls))
                         (is (= 1 (count @broadcast-calls)))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))

(deftest request-asset-download-propagates-and-logs-download-failure-test
  (async done
         (let [repo "asset-download-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               conn (asset-conn asset-uuid)
               download-error (ex-info "download failed" {:type :rtc.exception/download-asset-failed})
               log-calls (atom [])]
           (-> (p/with-redefs [worker-state/get-datascript-conn (fn [_repo]
                                                                  conn)
                               platform/current (fn [] {})
                               platform/asset-stat (fn [_platform _repo _file-name]
                                                     (p/resolved nil))
                               sync-assets/download-remote-asset! (fn [& _args]
                                                                    (p/rejected download-error))
                               sync-assets/log-request-asset-download-failed!
                               (fn [repo' asset-uuid' error']
                                 (swap! log-calls conj [repo' asset-uuid' error']))]
                 (sync-assets/request-asset-download!
                  repo
                  asset-uuid
                  {:current-client-f (fn [_repo]
                                       {:graph-id graph-id})
                   :enqueue-asset-task-f (fn [_client task]
                                           (execute-enqueued-asset-task! task))
                   :broadcast-rtc-state!-f (fn [& _args] nil)}))
               (p/then (fn [_]
                         (is false "expected download failure to reject")))
               (p/catch (fn [error]
                          (is (= download-error error))
                          (is (= [[repo asset-uuid download-error]] @log-calls))))
               (p/finally done)))))

(deftest request-asset-download-failure-does-not-block-later-downloads-test
  (async done
         (let [repo "asset-download-repo"
               graph-id "graph-1"
               missing-uuid (random-uuid)
               ok-uuid (random-uuid)
               conn (asset-conn missing-uuid)
               _ (ldb/transact! conn [{:block/uuid ok-uuid
                                       :logseq.property.asset/type "png"
                                       :logseq.property.asset/remote-metadata {:type "png"}}])
               client {:repo repo
                       :graph-id graph-id
                       :asset-queue (atom (p/resolved nil))}
               download-calls (atom [])]
           (-> (p/with-redefs [worker-state/*db-sync-client (atom client)
                               worker-state/get-datascript-conn (fn [_repo] conn)
                               platform/current (fn [] {})
                               platform/asset-stat (fn [& _args] (p/resolved nil))
                               client-op/remove-asset-op (fn [& _args] nil)
                               shared-service/broadcast-to-clients! (fn [& _args] nil)
                               sync-presence/rtc-state-payload (fn [& _args] {})
                               sync-assets/log-request-asset-download-failed! (fn [& _args] nil)
                               sync-assets/download-remote-asset!
                               (fn [_repo _graph-id asset-uuid _asset-type]
                                 (swap! download-calls conj asset-uuid)
                                 (if (= missing-uuid asset-uuid)
                                   (p/rejected (ex-info "download asset failed"
                                                        {:type :rtc.exception/download-asset-failed
                                                         :data {:status 404}}))
                                   (p/resolved nil)))]
                 (p/let [first-result (-> (db-sync/request-asset-download! repo missing-uuid)
                                          (p/then (fn [_] {:error nil}))
                                          (p/catch (fn [e] {:error e})))
                         _ (-> (db-sync/request-asset-download! repo ok-uuid)
                               (p/catch (fn [_] nil)))]
                   (is (= 404 (-> first-result :error ex-data :data :status))
                       "the failing download must still reject for its own caller")
                   (is (= [missing-uuid ok-uuid] @download-calls)
                       "a 404 on one asset must not stop later queued downloads")))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))

(deftest upload-remote-asset-serializes-resolved-encrypted-payload-test
  (async done
         (let [repo "asset-upload-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               checksum "sha-256-value"
               asset-bytes (js/Uint8Array. #js [1 2 3])
               encrypted-payload {:cipher "encrypted-payload"}
               expected-body (ldb/write-transit-str encrypted-payload)
               fetch-call* (atom nil)
               encrypt-input* (atom nil)
               original-fetch js/fetch
               db-sync-config @worker-state/*db-sync-config]
           (reset! worker-state/*db-sync-config
                   {:http-base "https://sync.example.test"})
           (set! js/fetch
                 (fn [url opts]
                   (if (= "POST" (.-method opts))
                     (p/resolved (js/Response. "{\"mode\":\"proxy\"}"))
                     (do
                       (reset! fetch-call* {:url url :body (.-body opts)})
                       (p/resolved (js/Response. nil))))))
           (-> (p/with-redefs [sync-assets/graph-aes-key
                               (fn [_repo _graph-id _fail-fast-f]
                                 (p/resolved "aes-key"))
                               platform/current
                               (fn [] {})
                               platform/asset-read-bytes!
                               (fn [_platform _repo _file-name]
                                 (p/resolved asset-bytes))
                               crypt/<encrypt-uint8array
                               (fn [_aes-key payload]
                                 (reset! encrypt-input* payload)
                                 (p/resolved encrypted-payload))
                               shared-service/broadcast-to-clients!
                               (fn [& _] nil)]
                 (sync-assets/upload-remote-asset!
                  repo graph-id asset-uuid "png" checksum))
               (p/then
                (fn [_]
                  (is (instance? js/Uint8Array @encrypt-input*))
                  (is (= expected-body (:body @fetch-call*)))))
               (p/catch
                (fn [error]
                  (is false (str "unexpected error: " error))))
               (p/finally
                 (fn []
                   (set! js/fetch original-fetch)
                   (reset! worker-state/*db-sync-config db-sync-config)
                   (done)))))))

(deftest upload-remote-asset-records-missing-local-file-test
  (async done
         (let [repo "asset-upload-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               checksum "sha-256-value"
               missing-file (str "assets/" asset-uuid ".pdf")
               read-error (js/Error. "ENOENT: no such file or directory")
               original-fetch js/fetch
               db-sync-config @worker-state/*db-sync-config
               fetch-called? (atom false)
               broadcasts (atom [])]
           (reset! worker-state/*db-sync-config
                   {:http-base "https://sync.example.test"})
           (set! js/fetch
                 (fn [& _args]
                   (reset! fetch-called? true)
                   (p/resolved #js {:ok true
                                     :status 200})))
           (-> (p/with-redefs [sync-assets/graph-aes-key
                               (fn [_repo _graph-id _fail-fast-f]
                                 (p/resolved nil))
                               platform/current
                               (fn [] {})
                               platform/asset-read-bytes!
                               (fn [_platform _repo _file-name]
                                 (p/rejected read-error))
                               shared-service/broadcast-to-clients!
                               (fn [event payload]
                                 (swap! broadcasts conj [event payload]))]
                 (sync-assets/clear-missing-asset-upload-files! repo)
                 (sync-assets/upload-remote-asset!
                  repo graph-id asset-uuid "pdf" checksum))
               (p/then
                (fn [_]
                  (is false "expected missing local file to reject")))
               (p/catch
                (fn [error]
                  (is (= :rtc.exception/read-asset-failed (:type (ex-data error))))
                  (is (false? @fetch-called?))
                  (is (= [] @broadcasts))
                  (is (= [{:asset-id (str asset-uuid)
                           :asset-type "pdf"
                           :file missing-file}]
                         (sync-assets/get-missing-asset-upload-files repo)))))
               (p/finally
                 (fn []
                   (set! js/fetch original-fetch)
                   (reset! worker-state/*db-sync-config db-sync-config)
                   (sync-assets/clear-missing-asset-upload-files! repo)
                   (done)))))))

(deftest download-missing-remote-assets-downloads-only-missing-sync-assets-test
  (async done
         (let [repo "asset-prefetch-repo"
               graph-id "graph-1"
               missing-uuid (random-uuid)
               existing-uuid (random-uuid)
               local-uuid (random-uuid)
               external-uuid (random-uuid)
               conn (d/create-conn db-schema/schema)
               stat-calls (atom [])
               download-calls (atom [])]
           (ldb/transact!
            conn
            [{:db/ident :logseq.class/Asset}
             {:block/uuid missing-uuid
              :block/tags #{:logseq.class/Asset}
              :logseq.property.asset/type "png"
              :logseq.property.asset/checksum "missing-checksum"
              :logseq.property.asset/remote-metadata {:checksum "missing-checksum"
                                                      :type "png"}}
             {:block/uuid existing-uuid
              :block/tags #{:logseq.class/Asset}
              :logseq.property.asset/type "pdf"
              :logseq.property.asset/checksum "existing-checksum"
              :logseq.property.asset/remote-metadata {:checksum "existing-checksum"
                                                      :type "pdf"}}
             {:block/uuid local-uuid
              :block/tags #{:logseq.class/Asset}
              :logseq.property.asset/type "jpg"
              :logseq.property.asset/checksum "local-checksum"}
             {:block/uuid external-uuid
              :block/tags #{:logseq.class/Asset}
              :logseq.property.asset/type "gif"
              :logseq.property.asset/checksum "external-checksum"
              :logseq.property.asset/remote-metadata {:checksum "external-checksum"
                                                      :type "gif"}
              :logseq.property.asset/external-url "https://example.com/asset.gif"}])
           (-> (p/with-redefs [worker-state/get-datascript-conn (fn [_repo]
                                                                  conn)
                               platform/current (fn [] {})
                               platform/asset-stat
                               (fn [_platform repo' file-name]
                                 (swap! stat-calls conj [repo' file-name])
                                 (p/resolved (when (= file-name (str existing-uuid ".pdf"))
                                               {:size 10})))
                               sync-assets/download-remote-asset!
                               (fn [& args]
                                 (swap! download-calls conj args)
                                 (p/resolved nil))]
                 (sync-assets/download-missing-remote-assets! repo graph-id))
               (p/then (fn [result]
                         (is (= {:total 2
                                 :downloaded 1
                                 :skipped-existing 1
                                 :failed 0}
                                result))
                         (is (= #{[repo (str existing-uuid ".pdf")]
                                  [repo (str missing-uuid ".png")]}
                                (set @stat-calls)))
                         (is (= [[repo graph-id missing-uuid "png"]]
                                @download-calls))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))

(deftest download-remote-assets-if-missing-continues-past-failures-test
  (async done
         (let [repo "asset-prefetch-repo"
               graph-id "graph-1"
               failed-uuid (random-uuid)
               ok-uuid (random-uuid)
               candidates [{:asset-uuid failed-uuid
                            :asset-type "png"}
                           {:asset-uuid ok-uuid
                            :asset-type "png"}]
               download-calls (atom [])
               log-calls (atom [])]
           (-> (p/with-redefs [platform/current (fn [] {})
                               platform/asset-stat
                               (fn [& _args]
                                 (p/resolved nil))
                               sync-assets/log-request-asset-download-failed!
                               (fn [repo' asset-uuid' error']
                                 (swap! log-calls conj [repo' asset-uuid' error']))
                               sync-assets/download-remote-asset!
                               (fn [_repo _graph-id asset-uuid _asset-type]
                                 (swap! download-calls conj asset-uuid)
                                 (if (= failed-uuid asset-uuid)
                                   (p/rejected (ex-info "download asset failed"
                                                        {:type :rtc.exception/download-asset-failed
                                                         :data {:status 404}}))
                                   (p/resolved nil)))]
                 (sync-assets/download-remote-assets-if-missing!
                  repo graph-id candidates))
               (p/then (fn [result]
                         (is (= #{failed-uuid ok-uuid} (set @download-calls))
                             "a failed download must not stop the remaining assets")
                         (is (= {:total 2
                                 :downloaded 1
                                 :skipped-existing 0
                                 :failed 1}
                                result))
                         (is (= 1 (count @log-calls)))
                         (is (= repo (first (first @log-calls))))
                         (is (= failed-uuid (second (first @log-calls))))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))

(deftest download-remote-assets-preserves-access-and-local-failures-test
  (async done
    (let [access-uuid (random-uuid)
          local-uuid (random-uuid)
          cause (js/Error. "asset write failed")
          access-error (ex-info "download asset failed" {:type :rtc.exception/download-asset-failed
                                                        :data {:status 403}})
          local-error (ex-info "download asset failed" {:type :rtc.exception/download-asset-failed} cause)
          errors {access-uuid access-error local-uuid local-error}]
      (-> (p/with-redefs [platform/current (constantly {})
                         platform/asset-stat (fn [& _] (p/resolved nil))
                         sync-assets/log-request-asset-download-failed! (fn [& _] nil)
                         sync-assets/download-remote-asset!
                         (fn [_repo _graph-id asset-uuid _asset-type]
                           (p/rejected (get errors asset-uuid)))]
            (p/all
             (mapv (fn [[asset-uuid expected]]
                     (-> (sync-assets/download-remote-assets-if-missing!
                          "asset-failure-repo" "graph-1" [{:asset-uuid asset-uuid :asset-type "png"}])
                         (p/then (fn [_] (is false "Only a missing object may continue")))
                         (p/catch (fn [error]
                                    (is (identical? expected error))
                                    (when (= asset-uuid local-uuid)
                                      (is (identical? cause (ex-cause error))))))))
                   errors)))
          (p/catch (fn [error] (is false (str error))))
          (p/finally done)))))

(deftest download-remote-asset-clears-progress-when-content-length-is-compressed-size-test
  (async done
         (-> (p/let [gzip (download-remote-asset-progress!
                           {:content-length 38
                            :content-encoding "gzip"
                            :decoded-size 3240})
                     deflate (download-remote-asset-progress!
                              {:content-length 38
                               :content-encoding "deflate"
                               :decoded-size 3240})]
               (doseq [{:keys [ok progress progress-events writes]} [gzip deflate]]
                 (is (true? ok))
                 (is (= [{:direction :download :loaded 0 :total 38}
                         {:direction :download :loaded 3240 :total 3240}]
                        progress-events))
                 (is (true? (transfer-active? (first progress-events))))
                 (is (= {:direction :download :loaded 3240 :total 3240} progress))
                 (is (false? (transfer-active? progress)))
                 (is (= 1 (count writes)))
                 (is (= 3240 (:byte-length (first writes))))))
             (p/catch (fn [error]
                        (is false (str "unexpected error: " error))))
             (p/finally done))))

(deftest download-remote-asset-keeps-compressed-download-active-until-body-arrives-test
  (async done
         (let [body-p (p/deferred)
               started (p/deferred)
               started? (atom false)
               original-fetch js/fetch
               db-sync-config @worker-state/*db-sync-config
               repo "asset-download-progress-repo"
               graph-id "graph-1"
               asset-uuid (random-uuid)
               asset-id (str asset-uuid)
               broadcasts (atom [])]
           (reset! worker-state/*db-sync-config
                   {:http-base "https://sync.example.test"})
           (set! js/fetch
                 (fn [_url _opts]
                   (p/resolved (doto (mock-ok-download-response
                                      {:content-length 38
                                       :content-encoding "gzip"
                                       :decoded-size 3240})
                                 (aset "arrayBuffer" (fn [] body-p))))))
           (-> (p/with-redefs [sync-auth/<resolve-ws-token
                               (fn [] (p/resolved "synthetic-progress-token"))
                               sync-assets/graph-aes-key
                               (fn [_repo _graph-id _fail-fast-f]
                                 (p/resolved nil))
                               platform/current
                               (fn [] {})
                               platform/asset-write-bytes!
                               (fn [_platform _repo _file-name _payload]
                                 (p/resolved nil))
                               shared-service/broadcast-to-clients!
                               (fn [event payload]
                                 (swap! broadcasts conj [event payload])
                                 (when (and (= :rtc-asset-upload-download-progress event)
                                            (compare-and-set! started? false true))
                                   (p/resolve! started true)))]
                 (let [download-p (sync-assets/download-remote-asset!
                                   repo graph-id asset-uuid "png")]
                   (p/let [_ started
                           in-flight (latest-asset-progress @broadcasts asset-id)
                           _ (p/resolve! body-p (js/ArrayBuffer. 3240))
                           _ download-p]
                     {:in-flight in-flight
                      :progress (latest-asset-progress @broadcasts asset-id)})))
               (p/then (fn [{:keys [in-flight progress]}]
                         (is (= {:direction :download :loaded 0 :total 38} in-flight))
                         (is (true? (transfer-active? in-flight)))
                         (is (= {:direction :download :loaded 3240 :total 3240} progress))
                         (is (false? (transfer-active? progress)))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally
                 (fn []
                   (set! js/fetch original-fetch)
                   (reset! worker-state/*db-sync-config db-sync-config)
                   (done)))))))

(deftest download-remote-asset-clears-progress-for-uncompressed-and-missing-content-length-test
  (async done
         (-> (p/let [identity-encoding (download-remote-asset-progress!
                                        {:content-length 3240
                                         :decoded-size 3240})
                     no-length (download-remote-asset-progress!
                                {:decoded-size 3240})]
               (doseq [{:keys [ok progress]} [identity-encoding no-length]]
                 (is (true? ok))
                 (is (= {:direction :download :loaded 3240 :total 3240} progress))
                 (is (false? (transfer-active? progress)))))
             (p/catch (fn [error]
                        (is false (str "unexpected error: " error))))
             (p/finally done))))

(deftest download-remote-asset-clears-progress-when-write-fails-test
  (async done
         (-> (download-remote-asset-progress!
              {:content-length 3240
               :decoded-size 3240
               :write-error (js/Error. "EACCES")})
             (p/then (fn [{:keys [ok progress]}]
                       (is (false? ok))
                       (is (= {:direction :download :loaded 0 :total 0} progress))
                       (is (false? (transfer-active? progress)))))
             (p/catch (fn [error]
                        (is false (str "unexpected error: " error))))
             (p/finally done))))

(deftest download-remote-assets-if-missing-bounds-download-concurrency-test
  (async done
         (let [repo "asset-prefetch-repo"
               graph-id "graph-1"
               candidates (mapv (fn [_]
                                   {:asset-uuid (random-uuid)
                                    :asset-type "png"})
                                 (range 12))
               active-downloads (atom 0)
               max-active-downloads (atom 0)
               download-calls (atom [])]
           (-> (p/with-redefs [platform/current (fn [] {})
                               platform/asset-stat
                               (fn [_platform _repo _file-name]
                                 (p/resolved nil))
                               sync-assets/download-remote-asset!
                               (fn [repo' graph-id' asset-uuid asset-type]
                                 (swap! download-calls conj [repo' graph-id' asset-uuid asset-type])
                                 (let [active (swap! active-downloads inc)]
                                   (swap! max-active-downloads max active))
                                 (p/let [_ (p/delay 20)]
                                   (swap! active-downloads dec)
                                   nil))]
                 (sync-assets/download-remote-assets-if-missing!
                  repo graph-id candidates))
               (p/then (fn [result]
                         (is (= {:total 12
                                 :downloaded 12
                                 :skipped-existing 0
                                 :failed 0}
                                result))
                         (is (= 12 (count @download-calls)))
                         (is (= 10 @max-active-downloads))))
               (p/catch (fn [error]
                          (is false (str "unexpected error: " error))))
               (p/finally done)))))


(deftest replacement-pdf-content-is-checked-before-writing-test
  (async done
         (let [repo "synthetic-content-check"
               asset-uuid (random-uuid)
               conn (asset-conn asset-uuid)
               healthy (.-buffer (js/Uint8Array. #js [37 80 68 70]))
               changed (.-buffer (js/Uint8Array. #js [37 80 68 71]))
               response (atom changed)
               writes (atom [])]
           (-> (p/let [checksum (db-asset/<get-file-array-buffer-checksum healthy)]
                 (ldb/transact! conn [{:block/uuid asset-uuid
                                      :logseq.property.asset/type "pdf"
                                      :logseq.property.asset/checksum checksum}])
                 (p/with-redefs [worker-state/*db-sync-config (atom {:http-base "http://127.0.0.1:1"})
                                 worker-state/get-datascript-conn (constantly conn)
                                 worker-state/get-id-token (constantly nil)
                                 sync-auth/<resolve-ws-token (fn [] (p/resolved "synthetic-token"))
                                 sync-assets/graph-aes-key (fn [& _] (p/resolved nil))
                                 js/fetch (fn [& _]
                                            (p/resolved #js {:ok true :status 200
                                                             :headers #js {:get (fn [_] "4")}
                                                             :arrayBuffer (fn [] (p/resolved @response))}))
                                 platform/current (constantly :synthetic-platform)
                                 platform/asset-write-bytes! (fn [_platform _repo _name payload]
                                                              (swap! writes conj payload)
                                                              (p/resolved nil))
                                 shared-service/broadcast-to-clients! (fn [& _] nil)]
                   (p/let [error (-> (sync-assets/download-remote-asset! repo "synthetic-graph" asset-uuid "pdf" true)
                                    (p/catch ex-data))]
                     (is (= :rtc.exception/download-asset-failed (:type error)))
                     (is (= :content-mismatch (get-in error [:data :reason])))
                     (is (empty? @writes))
                     (reset! response healthy)
                     (p/let [_ (sync-assets/download-remote-asset! repo "synthetic-graph" asset-uuid "pdf" true)]
                       (is (= 1 (count @writes)))
                       (is (identical? healthy (first @writes)))))))
               (p/catch (fn [error] (is false (str error))))
               (p/finally done)))))
