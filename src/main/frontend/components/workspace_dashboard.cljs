(ns frontend.components.workspace-dashboard
  (:require [clojure.string :as string]
            [frontend.state :as state]
            [frontend.components.buzz-workspace :as workspace]
            [frontend.components.dashboard-query :as query-card]
            [frontend.components.select :as select]
            [frontend.search :as search]
            [frontend.context.i18n :refer [t]]
            [frontend.rfx :as rfx]
            [io.factorhouse.hsx.core :as hsx]
            [logseq.shui.hooks :as hooks]
            [logseq.shui.ui :as shui]
            [promesa.core :as p]))

(defn- title
  [id]
  (case id
    "inbox" (t :workspace.dashboard/inbox)
    "recent" (t :workspace.dashboard/recent)
    "briefing" (t :workspace.dashboard/briefing)
    "query" (t :workspace.dashboard/query-card)))

(defn- local-date
  [stamp]
  (when (pos? (or stamp 0)) (.toLocaleString (js/Date. stamp))))

(defn- graph-name
  [repo]
  (some-> repo (.replace #"^logseq_db_" "")))

(defn- source-toggle
  [label value update!]
  [:label.flex.items-center.gap-2.text-sm
   [:input {:type "checkbox" :checked (boolean value)
            :on-change #(update! (.. % -target -checked))}]
   label])

(defn- move-module
  [modules index destination]
  (assoc modules index (modules destination) destination (modules index)))

(defn- observe-card-heights!
  [container]
  (let [cards (vec (array-seq (.-children container)))
        style (.getComputedStyle js/window container)
        previous-columns (volatile! nil)
        span! (fn [card height]
                (let [gap (js/parseFloat (.-columnGap style))
                      row (js/parseFloat (.-gridAutoRows style))]
                  (set! (.. card -style -gridRowEnd)
                        (str "span " (js/Math.ceil (/ (+ height gap) row))))))
        layout! (fn [entries]
                  ;; Named lines count the responsive tracks, even while an old column is implicit.
                  (let [columns (min (count cards)
                                     (count (re-seq #"\[card-column\]" (.-gridTemplateColumns style))))]
                    (if (= columns @previous-columns)
                      (doseq [entry (array-seq entries) :when (not= container (.-target entry))]
                        (span! (.-target entry) (.-blockSize (aget (.-borderBoxSize entry) 0))))
                      (do
                        (vreset! previous-columns columns)
                        (doseq [card cards] (set! (.. card -style -gridColumnStart) ""))
                        (let [heights (mapv #(.-height (.getBoundingClientRect %)) cards)]
                          (doseq [[card height] (map vector cards heights)] (span! card height)))
                        ;; Let Grid pack the saved order once, then keep each card in its column.
                        (let [offsets (mapv #(.-offsetLeft %) cards)
                              column-at (zipmap (take columns offsets) (range 1 (inc columns)))]
                          (doseq [[card x] (map vector cards offsets)]
                            (set! (.. card -style -gridColumnStart) (str (get column-at x)))))))))
        observer (js/ResizeObserver. layout!)]
    (layout! nil)
    (.observe observer container)
    (doseq [card cards] (.observe observer card #js {:box "border-box"}))
    (fn [] (.disconnect observer))))

(defn- selected-channels [{:keys [channelIds channelId]}]
  (or (seq channelIds) (when channelId [channelId])))

(hsx/defc page-scope [repo module change!]
  (let [[open? set-open!] (hooks/use-state false)
        [input set-input!] (hooks/use-state "")
        [results set-results!] (hooks/use-state [])
        query (hooks/use-debounced-value input 180)]
    (hooks/use-effect!
     (fn []
       (let [active? (volatile! true)]
         (if (and open? (seq (string/trim query)))
           (-> (search/block-search repo query {:page-only? true :built-in? false :enable-snippet? false})
               (p/then #(when @active? (set-results! %)))
               (p/catch #(when @active? (set-results! []))))
           (set-results! []))
         #(vreset! active? false)))
     [repo open? query])
    [:div.ls-dashboard-scope
     (shui/button {:variant :ghost :size :sm :aria-expanded open? :on-click #(set-open! (not open?))}
                  (or (:pageTitle module) (t :workspace.dashboard/current-graph))
                  (shui/tabler-icon "chevron-down" {:size 14}))
     (when open?
       [:div
        (when (:pageId module)
          (shui/button {:variant :ghost :size :sm
                        :on-click #(do (change! {:pageId nil :pageTitle nil}) (set-open! false))}
                       (t :workspace.dashboard/current-graph)))
        (select/select
         {:items (mapv (fn [row] {:value row :label (:block/title row)}) results)
          :extract-fn :label :extract-chosen-fn :value :close-modal? false
          :input-default-placeholder (t :workspace.dashboard/choose-page) :on-input set-input!
          :on-chosen (fn [page & _]
                       (change! {:pageId (str (:block/uuid page)) :pageTitle (:block/title page)})
                       (set-open! false))})])]))

(hsx/defc module-editor
  [modules set-modules! active-graph active-name channels types save! cancel! busy?]
  (let [[queries set-queries!] (hooks/use-state [])
        [query-error? set-query-error!] (hooks/use-state false)
        [profiles set-profiles!] (hooks/use-state [])
        built-ins #{"inbox" "recent" "briefing"}]
    (hooks/use-effect!
     (fn []
       (let [live? (volatile! true)]
         (-> (workspace/briefing-profiles!) (p/then #(when @live? (set-profiles! %))) (p/catch (fn [_] nil)))
         (-> (query-card/list-queries! active-graph)
             (p/then #(when @live? (set-queries! (vec (sort-by query-card/label %)))))
             (p/catch #(when @live? (set-query-error! true))))
         #(vreset! live? false)))
     [active-graph])
    [:div.flex.flex-col.gap-3
     (for [[index {:keys [instanceId type enabled graph channel queryId] :as module}] (map-indexed vector modules)]
       (let [change! (fn [patch] (set-modules! #(update % index merge patch)))
             selected (set (selected-channels module))
             sources (set (:sources (get types (keyword type))))
             set-channels! (fn [ids] (change! {:channelIds (vec ids) :channelId nil}))]
         [:section.rounded-lg.border.p-4 {:key instanceId :data-instance-id instanceId :aria-label (or (not-empty (:title module)) (title type))}
          [:div.flex.flex-wrap.items-center.justify-between.gap-2
           (source-toggle (title type) enabled #(change! {:enabled %}))
           [:div.flex.gap-1
            (for [[dest icon label] [[(dec index) "arrow-up" (t :workspace.dashboard/move-up)]
                                     [(inc index) "arrow-down" (t :workspace.dashboard/move-down)]]]
              (shui/button {:key icon :variant :ghost :size :sm :disabled (not (< -1 dest (count modules)))
                            :aria-label label :on-click #(set-modules! (fn [v] (move-module v index dest)))}
                           (shui/tabler-icon icon)))
            (when-not (built-ins instanceId)
              (shui/button {:variant :ghost :size :sm :aria-label (t :workspace.dashboard/remove-card)
                            :on-click #(set-modules! (fn [rows] (filterv (fn [r] (not= instanceId (:instanceId r))) rows)))}
                           (shui/tabler-icon "trash" {:size 16})))]]
          (when enabled
            [:div.mt-2.flex.flex-col.items-start.gap-2
             (when (:repeatable (get types (keyword type)))
               [:label.text-sm.flex.flex-col.gap-1 (t :workspace.dashboard/card-name)
                [:input.form-input {:value (or (:title module) "") :placeholder (title type)
                                    :on-change #(change! {:title (.. % -target -value)})}]])
             (when (sources "query")
               [:label.text-sm.flex.flex-col.gap-1 (t :workspace.dashboard/query-block)
                [:select.form-select {:value (or queryId "") :on-change #(change! {:queryId (.. % -target -value)})}
                 (when-not (some #(= queryId (str (:block/uuid %))) queries)
                   [:option {:value (or queryId "")} (t :workspace.dashboard/query-missing)])
                 (for [item queries]
                   [:option {:key (str (:block/uuid item)) :value (str (:block/uuid item))} (query-card/label item)])]])
             (when (and (sources "graph") active-graph)
               [:div
                (source-toggle active-name graph #(change! {:graph (when % active-graph) :pageId nil :pageTitle nil}))
                (when graph (page-scope active-graph module change!))])
             (when (sources "channel")
               (source-toggle (t :workspace.dashboard/channel-source) channel #(change! {:channel %})))
             (when (and channel (seq channels))
               [:details.ls-dashboard-scope
                [:summary (if (empty? selected) (t :workspace.dashboard/all-channels)
                            (string/join ", " (map #(str "#" (:name %)) (filter #(selected (:id %)) channels))))]
                [:div.flex.flex-col.gap-2.py-2
                 (source-toggle (t :workspace.dashboard/all-channels) (empty? selected) #(when % (set-channels! [])))
                 (for [room channels]
                   [:div {:key (:id room)}
                    (source-toggle (str "#" (:name room)) (selected (:id room))
                                   #(set-channels! ((if % conj disj) selected (:id room))))])]])
             (when (and channel (sources "followed"))
               [:div
                (source-toggle (t :workspace.dashboard/followed) (:followedOnly module) #(change! {:followedOnly %}))
                [:p.text-xs.opacity-70 (t :workspace.dashboard/followed-hint)]])
             (when (= type "briefing")
               (let [selected (some #(when (= (:agentId module) (:agent %)) %) profiles)]
                 [:div.flex.flex-col.gap-1
                  [:label.text-sm (t :workspace.dashboard/briefing-assistant)
                   [:select.form-select.block {:value (or (:agentId module) "")
                                               :on-change #(change! {:agentId (.. % -target -value)})}
                    (when-not selected
                      [:option {:value (or (:agentId module) "")} (t :workspace.dashboard/choose-assistant)])
                    (for [profile profiles]
                      [:option {:key (:agent profile) :value (:agent profile)} (:name profile)])]]
                  (when selected
                    [:span.text-xs.opacity-70 (str (:type selected) " · " (or (not-empty (:model selected)) (t :workspace.dashboard/device-model))
                                                   (when-let [effort (not-empty (:effort selected))] (str " · " effort)))])
                  [:p.text-xs.opacity-70 (t :workspace.dashboard/model-scope)]]))])]))
     [:div.flex.flex-wrap.gap-2
      (for [[k spec] types :when (:repeatable spec)]
        (let [type (name k)
              query? (= type "query")]
          (shui/button {:key type :variant :outline :size :sm :disabled (and query? (empty? queries))
                        :on-click #(set-modules! (fn [rows]
                                                  (conj rows (merge {:instanceId (str (random-uuid)) :type type :enabled true}
                                                                    (if query?
                                                                      {:queryId (str (:block/uuid (first queries)))}
                                                                      {:channel true :graph active-graph})))))}
                       (shui/tabler-icon "plus" {:size 14}) (title type))))]
     (when query-error? [:p.text-sm {:role "status"} (t :workspace.dashboard/source-unavailable)])
     [:div.flex.gap-2
      (shui/button {:size :sm :disabled busy? :on-click save!} (t :ui/save))
      (shui/button {:size :sm :variant :ghost :on-click cancel!} (t :ui/cancel))]]))

(defn- source-caption [{:keys [kind repo channelName pageTitle]}]
  (if (= kind "channel")
    (if (seq channelName) (str "#" channelName) (t :workspace.dashboard/channel-source))
    (or pageTitle (graph-name repo) (t :workspace.dashboard/graph-source))))

(defn- watched-channels [modules channels]
  (->> modules (mapcat #(or (selected-channels %) (map :id channels))) distinct sort vec))

(defn- groups [rows]
  (let [group-key (fn [{:keys [kind pageId thread id channel]}] [kind channel (or pageId thread id)])
        by-id (group-by group-key rows)]
    (map by-id (distinct (map group-key rows)))))

(defn- time-label [stamp]
  (when stamp
    (let [date (js/Date. stamp)]
      (if (= (.toDateString date) (.toDateString (js/Date.)))
        (.toLocaleTimeString date js/undefined #js {:hour "2-digit" :minute "2-digit"})
        (.toLocaleDateString date)))))

(defn- unavailable-sources [sources]
  (when (seq sources)
    [:p.text-sm.opacity-70 {:role "status"}
     (t :workspace.dashboard/source-unavailable) " · "
     (string/join " / " (map #(t (if (= % "channel") :workspace.dashboard/channel-source :workspace.dashboard/graph-source)) sources))]))

(defn- activity-list [id rows missing-sources]
  (let [inbox? (= id "inbox")]
    [:<>
     (unavailable-sources missing-sources)
     (if (seq rows)
       [:ul.ls-dashboard-list
        (for [[first-row :as children] (groups rows)]
          (let [many? (> (count children) 1)
                summary [:span.ls-dashboard-line
                         [:span.font-medium
                          (when inbox? (str (or (:author first-row) (t :workspace.dashboard/member)) " · "))
                          (source-caption first-row)]
                         (when inbox? [:span.text-xs.opacity-70 (t (if (= "mention" (:attention first-row))
                                                                     :workspace.dashboard/to-me :workspace.dashboard/replied))])
                         (when many? [:span.text-xs.opacity-60 (count children)])
                         [:time (time-label (:stamp first-row))]]
                entries (for [row children]
                          [:div.ls-dashboard-activity {:key (:key row)}
                           (workspace/source-link row (:text row))])]
            [:li {:key (:key first-row)}
             (if many?
               [:details
                [:summary [:span.min-w-0.flex-1
                           summary
                           (when inbox? [:span.ls-dashboard-quote (:text first-row)])]]
                entries]
               [:<> summary entries])]))]
       (when-not (seq missing-sources)
         [:p.text-sm.opacity-60 (t (if inbox? :workspace.dashboard/no-inbox :workspace.dashboard/no-recent))]))]))

(defn- brief-content [instance-id {:keys [brief agent lastChecked unavailable modelError assistantRequired pendingCount checkStatus coverageGaps] partial? :partial} open-editor!]
  [:div.ls-dashboard-brief
   (unavailable-sources unavailable)
   (when assistantRequired
     [:div {:role "status"}
      (shui/button {:variant :outline :size :sm :on-click open-editor!} (t :workspace.dashboard/choose-assistant))])
   (when modelError [:p.text-sm.opacity-70 {:role "status"} (t :workspace.dashboard/model-unavailable)])
   (when brief
     [:div.ls-dashboard-meta
      [:span (or (:agentName brief) (:name agent) (t :workspace.dashboard/assistant))]
      [:time (time-label (:from brief)) " – " (time-label (or (:to brief) (:generatedAt brief))) ]])
   (if (seq (:items brief))
     [:ul.ls-dashboard-list
      (for [[index {:keys [text sources source sourceIndex]}] (map-indexed vector (:items brief))]
        (let [refs (or sources [source])
              repeated (frequencies (map source-caption refs))]
          [:li {:key index}
         [:p.ls-dashboard-insight text]
         [:div.ls-dashboard-citations
          (for [ref refs]
            (let [caption (source-caption ref)
                  excerpt (string/trim (or (:text ref) ""))
                  label (if (and (> (get repeated caption) 1) (seq excerpt))
                          (if (> (count excerpt) 14) (str (subs excerpt 0 14) "…") excerpt)
                          caption)]
              [:span.ls-dashboard-citation {:key (:key ref) :title (str caption " · " excerpt)}
             (workspace/source-link ref
               [:<> (shui/tabler-icon (if (= "channel" (:kind ref)) "message" "file-text") {:size 13})
                [:span label]])]))
          (shui/button {:variant :ghost :size :sm :on-click #(workspace/open-briefing! instance-id (:generatedAt brief) (or sourceIndex index))}
                       (t :workspace.dashboard/continue))]]))]
     [:p.text-sm.opacity-70 (t (if brief :workspace.dashboard/no-highlights :workspace.dashboard/no-briefing))])
   (when (pos? (or pendingCount 0))
     [:p.text-xs.opacity-70 (t :workspace.dashboard/pending) " · " pendingCount])
   (when partial? [:p.text-xs.opacity-70 (t :workspace.dashboard/partial)])
   (for [[source {:keys [from to]}] coverageGaps]
     [:p.text-xs.opacity-70 {:key (name source)}
      (t :workspace.dashboard/unchecked-range) " · "
      (t (if (= source :graph) :workspace.dashboard/graph-source :workspace.dashboard/channel-source)) " · "
      (local-date from) " – " (local-date to)])
   (when (:generatedAt brief)
     [:div.text-xs.opacity-60 (t :workspace.dashboard/generated) " " (local-date (:generatedAt brief))])
   (when (and (pos? (or lastChecked 0)) (not= lastChecked (:generatedAt brief)))
     [:div.text-xs.opacity-60 (t :workspace.dashboard/checked) " " (local-date lastChecked)
      (when (= checkStatus "unchanged") (str " · " (t :workspace.dashboard/unchanged)))])])

(defn- use-channel-updates! [repo data set-data!]
  (let [channel-cards (filter #(and (:enabled %) (:channel %) (not= "briefing" (:type %))) (:modules data))
        watch-chat? (boolean (seq channel-cards))
        watched (watched-channels channel-cards (:channels data))
        followed? (boolean (some #(and (:enabled %) (:channel %) (:followedOnly %)) (:modules data)))]
    (hooks/use-effect!
     (fn []
       (when watch-chat?
         (let [active? (volatile! true)
               latest (volatile! 0)
               stop! (workspace/watch-channel-messages!
                      repo watched
                      (fn []
                        (let [request (vswap! latest inc)]
                          (-> (workspace/request! "dashboard" {})
                              (p/then (fn [snapshot]
                                        (when (and @active? (= request @latest) (not (:issue snapshot)))
                                          (set-data! #(merge % (select-keys snapshot [:cards :channels :inbox :recent :inboxUnavailable :recentUnavailable]))))))
                              (p/catch (fn [_] nil)))))
                      followed?)
               stop! (p/catch stop! (fn [_] nil))]
           (fn []
             (vreset! active? false)
             (p/then stop! (fn [stop] (when stop (stop))))))))
     [repo watch-chat? (string/join "," watched) followed?])))

(hsx/defc page
  [_route-match]
  (let [repo (rfx/use-sub [:git/current-repo])
        [data set-data!] (hooks/use-state nil)
        [modules set-modules!] (hooks/use-state nil)
        edit-revision (hooks/use-ref nil)
        open-editor! (fn [] (hooks/set-ref! edit-revision (:layoutRevision data)) (set-modules! (:modules data)))
        [busy? set-busy!] (hooks/use-state false)
        [refreshing set-refreshing!] (hooks/use-state #{})
        [error set-error!] (hooks/use-state nil)
        cards-ref (hooks/use-ref nil)
        card-order (string/join "," (keep #(when (:enabled %) (:instanceId %)) (:modules data)))
        refresh! (fn [id]
                   (set-refreshing! #(conj % id))
                   (-> (workspace/request! "dashboard-refresh" {:instanceId id})
                       (p/then (fn [snapshot]
                                 (when (= repo (state/get-current-repo))
                                   (set-data! (fn [current]
                                                (if (= (:layoutRevision current) (:layoutRevision snapshot)) snapshot current))))))
                       (p/catch (fn [_] (when (= repo (state/get-current-repo)) (set-error! "unavailable"))))
                       (p/finally (fn [] (set-refreshing! #(disj % id))))))
        update! (fn [action args done!]
                  (set-busy! true)
                  (set-error! nil)
                  (-> (workspace/request! action args)
                      (p/then (fn [result]
                                (when (= repo (state/get-current-repo))
                                  (if-let [issue (:issue result)]
                                    (set-error! issue)
                                    (do (set-data! result) (when done! (done!)))))))
                      (p/catch (fn [_] (when (= repo (state/get-current-repo)) (set-error! "unavailable"))))
                      (p/finally #(when (= repo (state/get-current-repo)) (set-busy! false)))))]
    (hooks/use-effect!
     (fn []
       (let [load! (fn [& _] (update! "dashboard" {} nil))]
         (set-data! nil)
         (set-modules! nil)
         (load!)
         (.on js/window.apis "buzz-dashboard-updated" load!)
         #(.off js/window.apis "buzz-dashboard-updated")))
     [repo])
    (use-channel-updates! repo data set-data!)
    (hooks/use-layout-effect!
     (fn [] (when-let [container (hooks/deref cards-ref)] (observe-card-heights! container)))
     [card-order (some? modules)])
    [:div.ls-workspace-dashboard.mx-auto.flex.w-full.max-w-5xl.flex-col.gap-4.py-5
     [:header.flex.flex-wrap.items-center.justify-between.gap-3
      [:h1.text-2xl.font-semibold (t :workspace.dashboard/title)]
      (when (and data (nil? modules))
        (shui/button {:variant :outline :size :sm :on-click open-editor!}
                     (t :workspace.dashboard/edit)))]
     (when error
       [:div.flex.flex-wrap.items-center.gap-2
        [:p.text-sm {:role "alert"}
         (case error
           "graph-unbound" (t :workspace.dashboard/graph-unbound)
           "assistant-required" (t :workspace.dashboard/assistant-required)
           (t :workspace.dashboard/unavailable))]
        (when (= error "assistant-required")
          (shui/button {:variant :outline :size :sm :on-click #(state/open-settings! :agent)}
                       (t :workspace.dashboard/assistant-settings)))])
     (cond
       modules
       (module-editor modules set-modules! (:activeGraph data) (:activeName data) (:channels data)
                      (:types data)
                      #(update! "dashboard-configure" {:modules modules :layoutRevision (hooks/deref edit-revision)} (fn [] (set-modules! nil)))
                      #(set-modules! nil) busy?)
       (nil? data)
       (when busy? [:p.text-sm.opacity-60 (t :workspace.agent/working)])
       (not-any? :enabled (:modules data))
       [:p.text-sm.opacity-70 (t :workspace.dashboard/no-modules)]
       :else
       [:div.ls-dashboard-cards {:ref cards-ref}
        (for [{:keys [instanceId type enabled graph channel queryId] :as module} (:modules data) :when enabled
              :let [card-title (or (not-empty (:title module)) (title type))
                    activity (get-in data [:cards (keyword instanceId)])]]
          [:section.rounded-lg.border.p-4 {:key instanceId :data-instance-id instanceId :aria-label card-title}
           [:div.mb-2.flex.flex-wrap.items-center.justify-between.gap-2
            [:h2.text-base.font-semibold card-title]
            (when (and (#{"inbox" "recent"} type) (seq (:items activity)))
              (shui/button {:variant :ghost :size :sm :on-click #(workspace/ask-card! (:items activity))}
                           (t :workspace.dashboard/ask-agent)))
            (when (and (= type "briefing") (or graph channel))
              (shui/button {:variant :ghost :size :sm :disabled (contains? refreshing instanceId)
                            :on-click #(refresh! instanceId)}
                           (t :workspace.dashboard/refresh)))]
           (case type
             ("inbox" "recent") (activity-list type (:items activity) (:missingSources activity))
             "query" ^{:key queryId} (query-card/card repo queryId)
             "briefing" (if (or graph channel)
                          (brief-content instanceId activity open-editor!)
                          [:div.flex.flex-col.items-start.gap-2
                           [:p.text-sm.opacity-70 (t :workspace.dashboard/no-briefing-sources)]
                           (shui/button {:size :sm :variant :outline :on-click open-editor!}
                                        (t :workspace.dashboard/edit))]))])])]))
