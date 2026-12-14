(ns frontend.components.buzz-workspace
  (:require [cljs-bean.core :as bean]
            [clojure.string :as string]
            [electron.ipc :as ipc]
            [frontend.context.i18n :refer [t]]
            [frontend.db.async :as db-async]
            [frontend.handler.db-based.sync :as rtc]
            [frontend.handler.editor.assets :as editor-assets]
            [frontend.handler.literature :as literature]
            [frontend.handler.notification :as notification]
            [frontend.handler.route :as route-handler]
            [frontend.rfx :as rfx]
            [logseq.db.frontend.entity-util :as entity]
            [frontend.state :as state]
            [goog.object :as gobj]
            [io.factorhouse.hsx.core :as hsx]
            [logseq.shui.hooks :as hooks]
            [logseq.shui.icon.v2 :as icon]
            [logseq.shui.ui :as shui]
            [promesa.core :as p]
            [reitit.frontend.easy :as rfe]))

(defn enabled? []
  (true? (some-> js/window .-apis (gobj/get "buzzWorkspace"))))

(defn dashboard-enabled? []
  (true? (some-> js/window .-apis (gobj/get "buzzDashboard"))))

(defn workspace-ui? []
  (true? (some-> js/window .-apis (gobj/get "buzzWorkspaceUi"))))

(defonce ^:private modules (atom {}))

(defn- module!
  [region]
  (let [[file export] (case region
                        (:agent :settings) ["workspace-agent" "LogseqBuzzAgent"]
                        :contacts ["workspace-contacts" "LogseqBuzzContacts"]
                        ["workspace" "LogseqBuzzChannels"])]
    (or (get @modules file)
        (let [load (js/Promise.
                    (fn [resolve reject]
                      (when-not (.getElementById js/document "ls-buzz-workspace-style")
                        (let [style (.createElement js/document "link")]
                          (set! (.-id style) "ls-buzz-workspace-style")
                          (set! (.-rel style) "stylesheet")
                          (set! (.-href style) "./js/ls-buzz/workspace.css")
                          (.appendChild (.-head js/document) style)))
                      (let [script (.createElement js/document "script")]
                        (set! (.-type script) "module")
                        (set! (.-src script) (str "./js/ls-buzz/" file ".js"))
                        (set! (.-onload script)
                              #(if-let [api (gobj/get js/window export)]
                                 (resolve api)
                                 (reject (js/Error. "Workspace module unavailable"))))
                        (set! (.-onerror script)
                              #(reject (js/Error. "Workspace module unavailable")))
                        (.appendChild (.-head js/document) script))))]
          (swap! modules assoc file load)
          load))))

(defn watch-channel-messages! [repo ids on-change watch-following?]
  (-> (module! :nav)
      (p/then (fn [api] ((gobj/get api "watchMessages") repo (clj->js ids) on-change watch-following?)))))

(defn keep-control-enter!
  "Let the browser activate a focused control before the editor's window shortcut handles Enter."
  ([e] (keep-control-enter! e #{"BUTTON"}))
  ([e tags]
   (when (and (= "Enter" (.-key e)) (contains? tags (.-tagName (.-target e)))
              (not (or (.-altKey e) (.-ctrlKey e) (.-metaKey e) (.-shiftKey e))))
     (.stopPropagation e))))

(hsx/defc workspace-region
  [region props]
  (let [theme (rfx/use-sub [:ui/theme])
        region-props (hooks/use-memo #(js/Object.assign #js {} props #js {:theme theme}) [props theme])
        node (hooks/use-ref nil)
        mounted (hooks/use-ref nil)
        latest (hooks/use-ref region-props)
        [load-error? set-load-error!] (hooks/use-state false)]
    (hooks/set-ref! latest region-props)
    (hooks/use-effect!
     (fn []
       (let [alive? (atom true)]
         (-> (module! region)
             (p/then (fn [module]
                       (when @alive?
                         (hooks/set-ref! mounted
                                         ((gobj/get module "mount") (hooks/deref node)
                                          (name region) (hooks/deref latest))))))
             (p/catch #(when @alive? (set-load-error! true))))
         (fn []
           (reset! alive? false)
           (when-let [instance (hooks/deref mounted)]
             ((gobj/get instance "dispose"))
             (hooks/set-ref! mounted nil)))))
     [region])
    (hooks/use-effect!
     (fn []
       (when-let [instance (hooks/deref mounted)]
         ((gobj/get instance "update") region-props))
       nil)
     [region-props])
    [:<>
     [:div {:ref node
            :on-key-down (when (#{:agent :nav} region) keep-control-enter!)
            :class (case region :nav "ls-buzz-nav-shell" :agent "ls-workspace-agent-shell" "")}]
     (when load-error? [:p.text-sm.opacity-70 {:role "alert"} (t :workspace.agent/unavailable)])]))

(defonce session (atom {}))

(defn- add-sources! [sources]
  (swap! session assoc :agent? true)
  (state/open-right-sidebar!)
  (-> (module! :agent)
      (p/then (fn [module] ((gobj/get module "addSources") sources)))
      (p/catch #(notification/show! (t :workspace.agent/unavailable) :error))))

(defn- checked-sources! [sources]
  (.invoke js/window.apis "buzz-workspace" #js ["workspace-sources" #js {:sources sources}]))

(defn- add-checked-sources! [sources]
  (-> (p/let [refs (checked-sources! sources)
              added (add-sources! refs)]
        (when (number? added)
          (notification/show! (t :workspace.dashboard/added-sources added) :success)))
      (p/catch #(notification/show! (t :workspace.agent/source-unavailable) :error))))

(defn ask-card! [sources]
  (when (seq sources) (add-checked-sources! (clj->js sources))))

(defn- graph-ref! [repo id kind]
  (p/let [block (db-async/<get-block repo id {:children? false})]
    (when-let [uid (:block/uuid block)]
      #js {:kind kind :repo repo :id (str uid) :label (or (:block/title block) (str uid))})))

(defn add-graph-source! [repo id kind]
  (-> (graph-ref! repo id kind)
      (p/then #(if % (add-sources! #js [%]) (notification/show! (t :workspace.agent/source-unavailable) :error)))
      (p/catch #(notification/show! (t :workspace.agent/source-unavailable) :error))))

(defn- search-graph! [repo query exact?]
  (if (string/blank? query)
    #js []
    (p/let [rows (if exact?
                   (db-async/<q repo {}
                     '[:find [(pull ?e [:db/id :block/uuid :block/title :logseq.property/hide? :logseq.property/deleted-at
                                        {:block/tags [:db/ident]} {:block/parent ...}
                                        {:block/page [:db/id :block/title :logseq.property/hide? :logseq.property/deleted-at]}]) ...]
                       :in $ ?title
                       :where [?e :block/title ?title]
                       (not [?e :logseq.property/built-in? true])
                       (not [?e :logseq.property/deleted-at _])]
                     query)
                   (state/<invoke-db-worker :thread-api/search-blocks repo query {:limit 24 :page-only? false :enable-snippet? false
                                                    :include-breadcrumb? true}))]
      (clj->js
       (mapv (fn [row]
               {:repo repo :id (str (:block/uuid row))
                :kind (if (or (:page? row) (entity/page? row)) "page" "graph")
                :label (or (:block.temp/original-title row) (:block/title row))
                :detail (or (get-in row [:block/page :block/title])
                            (some #(when (= (:block/uuid %) (:block/page row)) (:block/title %))
                                  (:block.temp/breadcrumb row))
                            (some-> row :block.temp/breadcrumb first :block/title))})
             (if exact? (remove #(or (entity/hidden? %) (entity/hidden? (:block/page %))) rows) rows))))))

(defn- open-source! [source]
  (let [{:keys [kind channel thread id repo asset] page-number :pdfPage} (js->clj source :keywordize-keys true)]
    (-> (p/let [_ (when (and repo (not= repo (state/get-current-repo)))
                    ;; The event returns the graph handler's promise as its value.
                    (p/then (state/pub-event! [:graph/switch repo]) identity))
                _ (when (and (= repo (state/get-current-repo)) (#{"channel" "graph" "page"} kind))
                    (checked-sources! #js [source]))]
          (when (or (nil? repo) (= repo (state/get-current-repo)))
            (cond
              (= kind "channel")
              (rfe/push-state :workspace-channel {} (cond-> {:channel channel} (seq id) (assoc :message id) thread (assoc :thread thread)))

              (and (= kind "paper") asset (pos-int? page-number))
              (p/let [pdf (db-async/<get-block repo (uuid asset) {:children? false})]
                (when (= repo (state/get-current-repo))
                  (if (= "pdf" (:logseq.property.asset/type pdf))
                    (state/pub-event! [:asset/show-preview pdf page-number])
                    (notification/show! (t :workspace.agent/source-unavailable) :error))))

              :else
              (route-handler/redirect-to-page! (uuid id)))))
        (p/catch #(notification/show! (t :workspace.agent/source-unavailable) :error)))))

(defn- graph-directory [repo]
  (let [users (get (state/get-state :rtc/users-info) repo)
        rows (fn [members]
               (clj->js (mapv (fn [m] {:userId (str (:user/uuid m))
                                       :name (or (:display-name m) (:user/name m))
                                       :username (:user/name m)}) members)))]
    (cond
      (not= repo (state/get-current-repo)) #js []
      (some? users) (rows users)
      (some #(= repo (:url %)) (state/get-rtc-graphs))
      (p/then (rtc/<rtc-get-users-info) rows)
      :else nil)))

(defn- contact-labels []
  #js {:title (t :workspace.channel/contacts)
       :find (t :workspace.channel/find-contact)
       :empty (t :workspace.channel/no-contacts)
       :unbound (t :workspace.channel/graph-unbound)
       :transfer (t :workspace.channel/transfer)
       :openTransfer #(state/open-settings! :collaboration)
       :unavailable (t :workspace.channel/unavailable)
       :connecting (t :workspace.channel/connecting)
       :reconnecting (t :workspace.channel/reconnecting)
       :offlineHistory (t :workspace.channel/offline-history)
       :loading (t :ui/loading)
       :back (t :header/go-back)
       :close (t :ui/close)
       :profile (t :account/profile)
       :channels (t :workspace.channel/title)
       :send (t :workspace.channel/message-contact)
       :unknown (t :workspace.channel/member)})

(defn- navigate-channel! [params]
  (let [route-match (state/get-route-match)]
    (when-not (and (= :workspace-channel (get-in route-match [:data :name]))
                   (= params (:query-params route-match)))
      (rfe/push-state :workspace-channel {} params))))

(defn- chat-selection-labels []
  #js {:select (t :workspace.agent/select-chat-messages)
       :add (t :workspace.channel/selection-agent)
       :count (t :workspace.channel/selection-count "{count}")
       :copy (t :ui/copy)
       :copied (t :workspace.channel/selection-copied "{count}")
       :forward (t :workspace.channel/selection-forward)
       :send (t :workspace.agent/send)
       :back (t :header/go-back)
       :destination (t :workspace.agent/destination)
       :queued (t :workspace.agent/queued "{name}")
       :attachment (t :workspace.channel/selection-attachment)
       :unavailable (t :workspace.agent/source-unavailable)
       :cancel (t :ui/cancel)
       :search (t :nav/search)
       :loading (t :workspace.channel/loading)
       :empty (t :workspace.channel/no-results)})

(declare briefing-profile!)

(defn- channel-summary! [mode channel rows]
  (p/let [agent (briefing-profile!)]
    (when-not agent (throw (js/Error. "assistant-required")))
    (.invoke js/window.apis "buzz-workspace"
             #js ["channel-summary" #js {:agent (clj->js agent) :channel channel :mode mode :sources rows}])))

(defn- channel-props
  [route-match repo]
  (let [{:keys [channel message thread view]} (:query-params route-match)
        navigate #(navigate-channel! (js->clj % :keywordize-keys true))]
    #js {:repo repo :contacts (contact-labels) :readDirectory graph-directory :channel channel :message message :thread thread :view view :navigate navigate :addSources add-sources!
         :generateSummary channel-summary! :openSource open-source! :askSources add-checked-sources!
         :assistantSettings #(state/open-settings! :agent)
         :visible (= :workspace-channel (get-in route-match [:data :name]))
         :labels #js {:channels (t :workspace.channel/title)
                      :summary #js {:menu (t :workspace.channel/summary-menu)
                                    :unread (t :workspace.channel/summary-unread)
                                    :today (t :workspace.channel/summary-today)
                                    :thread (t :workspace.channel/summary-thread)
                                    :working (t :workspace.agent/working)
                                    :empty (t :workspace.channel/summary-empty)
                                    :partial (t :workspace.channel/summary-partial)
                                    :unavailable (t :workspace.agent/source-unavailable)
                                    :assistant (t :workspace.channel/summary-assistant)
                                    :settings (t :workspace.dashboard/assistant-settings)
                                    :noHighlights (t :workspace.dashboard/no-highlights)
                                    :discuss (t :workspace.dashboard/continue) :close (t :ui/close)}
                      :chatSelection (chat-selection-labels)
                      :quote (t :workspace.channel/quote-selection)
                      :loading (t :workspace.channel/loading)
                      :empty (t :workspace.channel/empty)
                      :members (t :workspace.channel/members)
                      :search (t :workspace.channel/search)
                      :noMatches (t :workspace.channel/no-results)
                      :attachment (t :file/label)
                      :composer (t :workspace.channel/compose "{channel}")
                      :direct (t :workspace.channel/direct)
                      :newDirect (t :workspace.channel/new-direct)
                      :directCompose (t :workspace.channel/direct-compose "{person}")
                      :notFound (t :workspace.channel/not-found)
                      :delivery #js {:status #js {:sending (t :workspace.channel/sending)
                                                  :unknown (t :workspace.channel/delivery-unknown)
                                                  :failed (t :workspace.channel/send-failed)}
                                     :retry (t :graph/retry)
                                     :retryUnavailable (t :workspace.channel/retry-unavailable)}
                      :addSource (t :workspace.agent/add-source)}}))

(defn- workspace-nav-group [section expanded? heading body]
  [:div.sidebar-content-group.has-children.ls-workspace-nav-group
   {:class (when expanded? "is-expand") :data-section section
    :on-key-down #(keep-control-enter! % #{"A" "BUTTON"})}
   [:div.sidebar-content-group-inner
    [:div.hd.ls-workspace-nav-heading heading]
    body]])

(defn- contact-picker [repo trigger set-open!]
  (workspace-region :contacts
                    #js {:repo repo :readDirectory graph-directory :trigger (hooks/deref trigger)
                         :close (fn []
                                  (set-open! false)
                                  (some-> (hooks/deref trigger) (.focus)))
                         :opened (fn [channel thread]
                                   (set-open! false)
                                   (navigate-channel! (cond-> {:channel channel} thread (assoc :thread thread :message thread)))
                                   true)
                         :labels (contact-labels)}))

(hsx/defc channel-nav
  [route-match]
  (let [repo (rfx/use-sub [:git/current-repo])
        workspace? (contains? #{:workspace-channel :workspace-dashboard} (get-in route-match [:data :name]))
        [opened? set-opened!] (hooks/use-state workspace?)
        channels-key "workspace-channels"
        direct-key "workspace-direct"
        mounted? (or workspace? opened?)
        [direct-list set-direct-list!] (hooks/use-state nil)
        [picking? set-picking!] (hooks/use-state false)
        trigger (hooks/use-ref nil)
        channels-hidden? (rfx/use-sub [:ui/navigation-item-collapsed? channels-key])
        direct-hidden? (rfx/use-sub [:ui/navigation-item-collapsed? direct-key])
        channels-expanded? (and mounted? (not channels-hidden?))
        direct-expanded? (and mounted? (not direct-hidden?))
        heading-button (fn [key other-key expanded? icon-name label]
                         [:button.ls-workspace-direct-toggle
                          {:type "button" :aria-expanded (boolean expanded?) :aria-controls key
                           :on-click (fn []
                                       ;; Both lists start closed on a note. Mounting one must leave its sibling closed.
                                       (when-not mounted?
                                         (state/set-state! [:ui/navigation-item-collapsed? other-key] true))
                                       (state/set-state! [:ui/navigation-item-collapsed? key] (boolean expanded?))
                                       (set-opened! true))}
                          [:span.flex.items-center.text-sm.font-medium (icon/root icon-name {:size 16}) label]
                          [:span.ls-workspace-group-end (icon/root "chevron-right" {:class "more" :size 15})]])]
    (hooks/use-effect!
     (fn []
       (when workspace? (set-opened! true))
       nil)
     [workspace?])
    [:<>
     (workspace-nav-group
      "channels" channels-expanded?
      (heading-button channels-key direct-key channels-expanded? "message" (t :workspace.channel/title))
      [:div {:id channels-key}
       (when mounted?
         (let [props (channel-props route-match repo)]
           (gobj/set props "channelsCollapsed" (boolean channels-hidden?))
           (gobj/set props "directCollapsed" (boolean direct-hidden?))
           (gobj/set props "directList" direct-list)
           (workspace-region :nav props)))])
     (workspace-nav-group
      "direct" direct-expanded?
      [:<>
       (heading-button direct-key channels-key direct-expanded? "mail" (t :workspace.channel/direct))
       [:button.ls-workspace-group-add
        {:type "button" :aria-label (t :workspace.channel/new-direct) :title (t :workspace.channel/new-direct)
         :aria-haspopup "dialog" :aria-expanded picking?
         :on-click (fn [event] (hooks/set-ref! trigger (.-currentTarget event)) (set-picking! true))}
        (shui/tabler-icon "plus" {:size 15})]]
      [:div.logseq-buzz.ls-buzz-channel-list {:id direct-key :ref set-direct-list!}])
     (when picking? (contact-picker repo trigger set-picking!))]))

(hsx/defc contacts-button
  []
  (let [repo (rfx/use-sub [:git/current-repo])
        [open? set-open!] (hooks/use-state false)
        trigger (hooks/use-ref nil)
        label (t :workspace.channel/contacts)]
    [:<>
     (shui/button-ghost-icon :users
                             {:aria-label label :title label :aria-haspopup "dialog" :aria-expanded open?
                              :on-key-down keep-control-enter!
                              :on-click (fn [e]
                                          (hooks/set-ref! trigger (.-currentTarget e))
                                          (set-open! true))})
     (when open?
       (contact-picker repo trigger set-open!))]))

(defn- active-library-graph! [repo]
  (when-not (= (string/lower-case repo) (some-> (state/get-current-repo) string/lower-case))
    (throw (js/Error. "Return to the graph in the preview to save this paper.")))
  (state/get-current-repo))

(defn- agent-library-destination [bound create?]
  (let [repo (active-library-graph! bound)
        configured (get-in (literature/load-settings repo) [:zotero-binding :destination-page-uuid])
        label (t :literature/default-page-title)]
    (p/let [setting (when configured (state/<invoke-db-worker :thread-api/get-page-route-info repo configured))
            info (if (and (:page-uuid setting) (false? (:hidden? setting))) setting
                     (state/<invoke-db-worker :thread-api/get-page-route-info repo label))
            created (when (and create? (nil? (:page-uuid info)))
                      (active-library-graph! bound)
                      (literature/<default-destination! repo))]
      #js {:label (or (:page-title info) (:block/title created) label)
           :id (some-> (or (:page-uuid info) (:block/uuid created)) str)})))

(defn- agent-save-pdf [bound paper-id file]
  (let [repo (active-library-graph! bound)]
    (p/let [target (db-async/<get-block repo (uuid paper-id) {:children? false})
            _ (active-library-graph! bound)
            _ (when-not (:block/uuid target) (throw (js/Error. "Paper unavailable.")))
            blocks (editor-assets/db-based-save-assets!
                    repo [file] :target-block target :reuse-existing-pdf? true
                    :literature-action? true :auto-identify-literature? false :on-assets-saved identity)
            asset (first blocks)
            id (or (get-in asset [:block/link :block/uuid]) (:block/uuid asset))]
      (if id (str id) (throw (js/Error. "The PDF asset was not saved."))))))

(defn- agent-props
  []
  #js {:settings #(state/open-settings! :agent)
       :closeSettings state/close-settings!
       :confirmDiscard (fn []
                         (let [answer (p/deferred)
                               keep-editing! #(p/resolve! answer false)]
                           (.then (shui/dialog-confirm! nil
                                 {:title (t :workspace.agent/discard-question)
                                  :cancel-label (t :workspace.agent/keep-editing)
                                  :ok-label (t :workspace.agent/discard-changes)
                                  :content-props {:onKeyDownCapture (fn [event]
                                                                    (when (= "Escape" (.-key event))
                                                                      (keep-editing!)))}})
                                  #(p/resolve! answer %)
                                  (fn [_] (keep-editing!)))
                           answer))
       :openSource open-source!
       :searchGraph search-graph!
       :libraryDestination agent-library-destination
       :savePdf agent-save-pdf
       :currentPage #(when-let [id (state/get-current-page)]
                       (let [repo (state/get-current-repo)]
                         (p/let [block (db-async/<get-block repo id {:children? false})]
                           (when-let [uid (:block/uuid block)]
                             #js {:repo repo :id (str uid) :kind (if (entity/page? block) "page" "graph")
                                  :label (:block/title block)}))))
       :chooseFolder (fn [initial]
                       (p/let [result (ipc/ipc :showOpenDialog
                                               {:defaultPath initial
                                                :properties ["openDirectory" "createDirectory"]})]
                         (first (:filePaths (bean/->clj result)))))
       :labels #js {:title (t :workspace.agent/title)
                    :chatSelection (chat-selection-labels)
                    :sources (t :workspace.agent/sources)
                    :sourceKinds #js {:paper (t :workspace.agent/source-paper)
                                      :page (t :workspace.agent/source-page)
                                      :graph (t :workspace.agent/source-block)
                                      :channel (t :workspace.agent/source-message)
                                      :history (t :workspace.agent/source-history)}
                    :removeSource (t :workspace.agent/remove-source)
                    :share (t :workspace.agent/share-dialog)
                    :all (t :workspace.agent/share-all)
                    :selected (t :workspace.agent/share-selected)
                    :actions (t :workspace.agent/conversation-actions)
                    :messageActions (t :workspace.agent/message-actions)
                    :defaultDirectory (t :workspace.agent/default-directory)
                    :addSources (t :workspace.agent/choose-sources)
                    :graphSources (t :workspace.agent/graph-sources)
                    :chatSources (t :workspace.agent/chat-sources)
                    :pastSources (t :workspace.agent/history-sources)
                    :find (t :nav/search)
                    :emptyResults (t :workspace.channel/no-results)
                    :back (t :header/go-back)
                    :destination (t :workspace.agent/destination)
                    :loadingDestinations (t :workspace.agent/loading-destinations)
                    :noDestinations (t :workspace.agent/no-destinations)
                    :destinationsUnavailable (t :workspace.agent/destinations-unavailable)
                    :chooseNote (t :workspace.agent/choose-note)
                    :confirmSave (t :ui/save)
                    :newPage (t :editor/new-page)
                    :pageExists (t :page.validation/duplicate-name "{name}")
                    :confirmShare (t :workspace.agent/confirm-share)
                    :queued (t :workspace.agent/queued "{name}")
                    :viewConversation (t :workspace.agent/view-conversation)
                    :cancel (t :ui/cancel)
                    :sourceUnavailable (t :workspace.agent/source-unavailable)
                    :emptyReply (t :workspace.agent/empty-reply)
                    :openPdf (t :literature.library/open-pdf-action)
                    :searchOriginal (t :workspace/search-original)
                    :journalEntry (t :workspace/journal-new-page)
                    :choosePdf (t :workspace/choose-library-pdf)
                    :literatureRecord (t :workspace/bibliography-record)
                    :nameRequired (t :workspace.agent/name-required)
                    :projectUnavailable (t :workspace.agent/project-unavailable)
                    :replaceSource (t :workspace.agent/replace-source "{name}")
                    :targetUnavailable (t :workspace.agent/save-target-unavailable "{name}")
                    :close (t :ui/close)
                    :savedNote (t :workspace.agent/note-saved)
                    :create (t :workspace.agent/create)
                    :apply (t :workspace.agent/submit-settings)
                    :saved (t :workspace.agent/settings-saved)
                    :loading (t :workspace.agent/loading)
                    :ready (t :workspace.agent/available)
                    :missing (t :workspace.agent/codex-missing)
                    :needs-login (t :workspace.agent/codex-sign-in)
                    :unavailable (t :workspace.agent/unavailable)
                    :model (t :workspace.agent/model)
                    :defaultModel (t :workspace.agent/model-default)
                    :device (t :workspace.agent/device-codex)
                    :defaults (t :workspace.agent/device-defaults)
                    :profile (t :workspace.agent/profile)
                    :runtime (t :workspace.agent/run-settings)
                    :override (t :workspace.agent/agent-override)
                    :codexDefault (t :workspace.agent/codex-default)
                    :modelDefault (t :workspace.agent/catalog-model-default)
                    :chooseProject (t :workspace.agent/choose-project)
                    :outsideProject (t :workspace.agent/outside-project)
                    :thinking (t :workspace.agent/reasoning-effort)
                    :efforts #js {:none (t :workspace.agent/effort-none)
                                  :minimal (t :workspace.agent/effort-minimal)
                                  :low (t :workspace.agent/effort-low)
                                  :medium (t :workspace.agent/effort-medium)
                                  :high (t :workspace.agent/effort-high)
                                  :xhigh (t :workspace.agent/effort-xhigh)
                                  :automatic (t :workspace.agent/effort-automatic)
                                  :default (t :workspace.agent/effort-default)
                                  :unavailable (t :workspace.agent/effort-unavailable)}
                    :workspace (t :workspace.agent/working-directory)
                    :avatar (t :workspace.agent/avatar)
                    :install (t :plugin/install)
                    :login (t :account/sign-in)
                    :name (t :workspace.agent/name)
                    :instructions (t :workspace.agent/instructions)
                    :history (t :workspace.agent/history)
                    :newChat (t :workspace.agent/new-chat)
                    :startWith (t :workspace.agent/start-with)
                    :editAssistant (t :workspace.agent/edit-assistant "{name}")
                    :switchAssistant (t :workspace.agent/switch-assistant)
                    :switchChat (t :workspace.agent/switch-new-chat)
                    :emptyHistory (t :workspace.agent/history-empty)
                    :emptyChat (t :workspace.agent/chat-empty)
                    :conversation (t :workspace.agent/conversation)
                    :prompt (t :workspace.agent/compose)
                    :preparing (t :workspace.agent/preparing)
                    :working (t :workspace.agent/working)
                    :interrupted (t :workspace.agent/interrupted)
                    :retry (t :graph/retry)
                    :settings (t :nav/settings)
                    :you (t :workspace.agent/you)
                    :send (t :workspace.agent/send)
                    :stop (t :workspace.agent/stop)}})

(defn agent-settings []
  (workspace-region :settings (agent-props)))

(defn agent-sidebar []
  (workspace-region :agent (agent-props)))

(defn briefing-profile! []
  (p/let [module (module! :agent)
          profile ((gobj/get module "briefingProfile"))]
    (js->clj profile :keywordize-keys true)))

(defn briefing-profiles! []
  (p/let [module (module! :agent)
          profiles ((gobj/get module "briefingProfiles"))]
    (js->clj profiles :keywordize-keys true)))

(defn request!
  "Call the isolated workspace host from its native views."
  [operation args]
  (p/let [raw (.invoke js/window.apis "buzz-workspace" #js [operation (clj->js args)])
          result (if (and (some? raw) (gobj/get raw "cards")
                          (some #(gobj/get % "followedOnly") (array-seq (js/Object.values (gobj/get raw "cards")))))
                   (p/let [api (module! :nav)]
                     ((gobj/get api "finishDashboard") (gobj/get raw "activeGraph") raw))
                   raw)]
    (js->clj result :keywordize-keys true)))

(defn pin-query! [block]
  (-> (request! "dashboard-pin" {:repo (state/get-current-repo)
                                 :queryId (str (:block/uuid block)) :title (:block/title block)})
      (p/then #(if (:instanceId %)
                 (notification/show! (t :workspace.dashboard/query-pinned) :success)
                 (notification/show! (t :workspace.dashboard/source-unavailable) :error)))
      (p/catch #(notification/show! (t :workspace.dashboard/source-unavailable) :error))))

(defn- perform!
  [operation args accept]
  (swap! session assoc :busy operation :error nil)
  (-> (request! operation args)
      (p/then accept)
      (p/catch (fn [error]
                 (swap! session assoc :error (ex-message error))))
      (p/finally #(swap! session dissoc :busy))))

(defn- add-message!
  [message]
  (swap! session assoc :message message :briefing nil :agent? true :draft nil :saved nil)
  (state/open-right-sidebar!))

(defn open-briefing!
  [instance-id stamp index]
  (let [args {:instanceId instance-id :generated-at stamp :index index}]
    (if (workspace-ui?)
      (-> (request! "dashboard-context" args)
          (p/then (fn [result]
                    (let [sources (mapcat #(or (:sources %) [(:source %)]) (:items result))]
                      (ask-card! sources))))
          (p/catch #(notification/show! (t :workspace.agent/source-unavailable) :error)))
      (do (state/open-right-sidebar!)
          (swap! session assoc :agent? true)
          (perform! "dashboard-context" args
                    #(swap! session assoc :briefing (:items %) :message nil))))))

(defn source-link
  [{:keys [kind id channel thread] :as source} label]
  (case kind
    "channel" [:a {:href (rfe/href :workspace-channel {} (cond-> {:message id} channel (assoc :channel channel) thread (assoc :thread thread)))
                   :on-click (fn [event]
                               (.preventDefault event)
                               (open-source! (clj->js source)))} label]
    "graph" [:a {:href (rfe/href :page {:name id})
                 :on-click (fn [event]
                             (.preventDefault event)
                             (open-source! (clj->js source)))}
             label]))

(hsx/defc preview-channel
  [route-match]
  (let [selected (get-in route-match [:query-params :message])
        [messages set-messages!] (hooks/use-state nil)
        [error set-error!] (hooks/use-state nil)]
    (hooks/use-effect!
     (fn []
       (-> (request! "messages" {})
           (p/then set-messages!)
           (p/catch #(set-error! (ex-message %))))
       nil)
     [selected])
    (hooks/use-effect!
     (fn []
       (when (and messages selected)
         (some-> js/document (.getElementById selected) (.scrollIntoView)))
       nil)
     [messages selected])
    [:div.mx-auto.flex.w-full.max-w-3xl.flex-col.gap-4.p-6
     [:header
      [:h1.text-2xl.font-semibold (t :workspace.channel/title)]
      (when-let [channel-name (:name messages)]
        [:div.text-sm.opacity-70 channel-name])]
     (cond
       error [:p.text-sm {:role "alert"} error]
       (nil? messages) [:p.text-sm (t :workspace.channel/loading)]
       :else
       [:ul.divide-y
        (for [{:keys [id content time] :as message} (:rows messages)]
          [:li.flex.flex-col.items-start.gap-1.py-3 {:key id :id id}
           [:div.min-w-0.max-w-full
            [:time.text-xs.opacity-60 time]
            [:p.whitespace-pre-wrap.break-words content]]
           (shui/button {:variant :ghost :size :sm :on-click #(add-message! message)}
                        (t :workspace.agent/add-message))])])]))

(hsx/defc channel
  [route-match]
  (let [repo (rfx/use-sub [:git/current-repo])]
    (if (workspace-ui?)
      (workspace-region :channel (channel-props route-match repo))
      (preview-channel route-match))))

(hsx/defc agent-panel
  [repo]
  (let [{:keys [message target draft saved busy error briefing]} (hooks/use-atom-value session)
        [prompt set-prompt!] (hooks/use-state "")
        ready? (or (seq briefing) (and message target))]
    [:section.flex.flex-col.gap-3.p-3
     (when message
       [:div.flex.flex-col
        [:a.font-medium {:href (rfe/href :workspace-channel {} {:message (:id message)})}
         (t :workspace.channel/title)]
        [:p.line-clamp-3.text-sm.opacity-70 (:content message)]])
     (when (seq briefing)
       [:ul.space-y-1
        (for [{:keys [source text]} briefing]
          [:li.text-sm {:key (:key source)} (source-link source text)])])
     (if target
       [:div.flex.flex-col
        (if (= repo (:repo target))
          [:a.font-medium {:href (rfe/href :page {:name (:id target)})} (:title target)]
          [:span.font-medium (:title target)])
        [:span.text-sm.opacity-70 (:name target)]]
       (shui/button {:size :sm :variant :outline :disabled (or (nil? repo) (some? busy))
                     :on-click #(perform! "prepare" {:repo repo}
                                         (fn [result]
                                           (swap! session assoc :target result :draft nil :saved nil)))}
                    (t :workspace.agent/add-paper)))
     [:form.flex.flex-col.gap-2
      {:on-submit (fn [e]
                    (.preventDefault e)
                    (when (and ready? (nil? busy) (not (string/blank? prompt)))
                      (perform! "draft" {:message-id (:id message) :briefing (boolean (seq briefing)) :prompt prompt}
                                (fn [result]
                                  (when (:text result)
                                    (swap! session assoc :draft result :saved nil))))))}
      [:textarea.w-full.rounded-md.border.bg-transparent.p-2.text-sm
       {:aria-label (t :workspace.agent/prompt)
        :placeholder (t :workspace.agent/prompt)
        :value prompt :rows 3
        :on-change #(set-prompt! (.. % -target -value))}]
      (shui/button {:size :sm :type "submit"
                    :disabled (or (not ready?) (some? busy) (string/blank? prompt))}
                   (t :workspace.agent/draft))]
     (when busy
       [:div.flex.items-center.justify-between
        [:p.text-sm.opacity-70 {:role "status"} (t :workspace.agent/working)]
        (when (= busy "draft")
          (shui/button {:size :sm :variant :ghost :on-click #(request! "stop-draft" {})}
                       (t :workspace.agent/stop)))])
     (when error
       [:p.text-sm {:role "alert"} error])
     (when draft
       [:div.flex.flex-col.gap-2
        [:p.whitespace-pre-wrap.text-sm (:text draft)]
        (when target
          (shui/button {:size :sm :variant :outline :disabled (some? busy)
                        :on-click #(perform! "save" {} (fn [result] (swap! session assoc :saved result)))}
                       (t :workspace.agent/save)))])
     (when saved
       [:div.flex.flex-col.gap-2
        [:p.text-sm {:role "status"} (t :workspace.agent/saved) " " (:name saved)]
        (shui/button {:size :sm :variant :outline :disabled (some? busy)
                      :on-click #(perform! "share" {}
                                          (fn [result] (swap! session assoc-in [:saved :sent] (:id result))))}
                     (t :workspace.agent/share))
        (when (:sent saved)
          [:a.text-sm {:href (rfe/href :workspace-channel {} {:message (:sent saved)})}
           (t :workspace.agent/open-sent)])])]))
