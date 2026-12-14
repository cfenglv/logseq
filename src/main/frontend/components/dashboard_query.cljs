(ns frontend.components.dashboard-query
  (:require [clojure.string :as string]
            [frontend.components.buzz-workspace :as workspace]
            [frontend.components.query.builder :as builder]
            [frontend.components.query.result :as query-result]
            [frontend.context.i18n :refer [t]]
            [frontend.db.async :as db-async]
            [frontend.db.hooks :as db-hooks]
            [frontend.rfx :as rfx]
            [frontend.state :as state]
            [frontend.ui :as ui]
            [logseq.shui.ui :as shui]
            [io.factorhouse.hsx.core :as hsx]
            [logseq.db.frontend.entity-util :as entity-util]))

(defn- visible? [block]
  (and block (not (entity-util/hidden? block)) (not (entity-util/hidden? (:block/page block)))))

(defn list-queries! [repo]
  (db-async/<q repo {}
    '[:find [(pull ?block [:block/uuid :block/title
                           {:block/page [:block/title]} {:logseq.property/query [:block/title]}]) ...]
      :where [?block :logseq.property/query ?value]
             (not [?block :logseq.property/deleted-at _])
             (not [?block :logseq.property/hide? true])
             [?block :block/page ?page]
             (not [?page :logseq.property/deleted-at _])
             (not [?page :logseq.property/hide? true])]))

(defn label [block]
  (or (some-> (:block/title block) string/trim not-empty)
      (get-in block [:logseq.property/query :block/title])
      (get-in block [:block/page :block/title])))

(defn- link [repo block text]
  (workspace/source-link {:kind "graph" :repo repo :id (str (:block/uuid block))} text))

(hsx/defc preview [repo owner query-text]
  (let [[dsl? q] (builder/block-query-input query-text)
        repo-config (state/config-for-repo (rfx/use-sub [:config]) repo)
        [config q] (query-result/prepare-inputs {:dsl-query? dsl? :block owner
                                           :cards? (boolean (some #(= :logseq.class/Cards (:db/ident %)) (:block/tags owner)))
                                           :current-page-title (get-in owner [:block/page :block/title])} q repo-config)
        rows (query-result/use-query-result config q)
        ids (->> rows (keep (fn [row] (cond (uuid? row) row (map? row) (:block/uuid row)))) distinct (take 7) vec)
        blocks (filter visible? (db-hooks/use-blocks ids))]
    [:<>
     (cond
       (nil? rows) [:p.text-sm.opacity-60 (t :workspace.agent/working)]
       (empty? rows) [:p.text-sm.opacity-60 (t :search/no-result)]
       (empty? ids) [:p.text-sm.opacity-60 (t :workspace.dashboard/query-no-links)]
       :else [:<>
              (when (seq blocks)
                (shui/button {:variant :ghost :size :sm
                              :on-click #(workspace/ask-card! (mapv (fn [b] {:kind "graph" :repo repo :id (str (:block/uuid b))}) blocks))}
                             (t :workspace.dashboard/ask-agent)))
              [:ul.ls-dashboard-list
               (for [block blocks]
                [:li {:key (str (:block/uuid block)) :data-result-id (str (:block/uuid block))}
                 (link repo block (or (not-empty (:block/title block)) (get-in block [:block/page :block/title])))])]])]))

(hsx/defc with-query [repo owner value-id]
  (let [{:keys [status value]} (db-hooks/use-block-projection-snapshot value-id identity)]
    [:<>
     (cond
       (= status :loading) [:p.text-sm.opacity-60 (t :workspace.agent/working)]
       (or (nil? value) (:logseq.property/deleted-at value))
       [:p.text-sm.opacity-70 {:role "status"} (t :workspace.dashboard/query-missing)]
       (string/blank? (:block/title value)) [:p.text-sm.opacity-60 (t :search/no-result)]
       :else
       ^{:key (:block/title value)}
       (ui/catch-error
         [:p.text-sm.opacity-70 {:role "status"} (t :query/error)]
         (preview repo owner (:block/title value))))
     [:div.mt-2.text-xs (link repo owner (t :workspace.dashboard/open-query))]]))

(hsx/defc card [repo query-id]
  (let [{:keys [status value]} (db-hooks/use-block-projection-snapshot (uuid query-id) identity)
        value-id (get-in value [:logseq.property/query :block/uuid])]
    (cond
      (= :loading status) [:p.text-sm.opacity-60 (t :workspace.agent/working)]
      (and (visible? value) value-id) (with-query repo value value-id)
      :else [:p.text-sm.opacity-70 {:role "status"} (t :workspace.dashboard/query-missing)])))
