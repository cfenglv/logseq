(ns frontend.extensions.mermaid
  (:require [clojure.string :as string]
            [frontend.context.i18n :refer [t]]
            [frontend.loader :as loader]
            [frontend.rfx :as rfx]
            [frontend.ui :as ui]
            [goog.object :as gobj]
            [io.factorhouse.hsx.core :as hsx]
            [logseq.shui.hooks :as hooks]
            [promesa.core :as p]))

(def language "mermaid")

(defn language?
  [value]
  (= language (some-> value string/lower-case)))

(defonce ^:private *engine (atom nil))
(defonce ^:private *theme (volatile! nil))

(defn- load-engine!
  []
  (or @*engine
      (reset! *engine
              (p/create
               (fn [resolve reject]
                 (let [deferred (loader/load "./js/mermaid/mermaid.min.js"
                                             #(resolve (gobj/get js/window "mermaid")))]
                   (.addErrback ^js deferred reject)))))))

(defn- render-svg!
  [source theme]
  (p/let [engine (load-engine!)]
    (when-not (= @*theme theme)
      (js-invoke engine "initialize" #js {:startOnLoad false
                                          :securityLevel "strict"
                                          :htmlLabels false
                                          :suppressErrorRendering true
                                          :theme theme})
      (vreset! *theme theme))
    (p/let [result (js-invoke engine "render" (str "mermaid-" (random-uuid)) source)]
      (gobj/get result "svg"))))

(hsx/defc preview
  [source]
  (let [theme (if (= "dark" (rfx/use-sub [:ui/theme])) "dark" "default")
        [result set-result!] (hooks/use-state nil)]
    (hooks/use-effect!
     (fn []
       (let [*active? (volatile! true)
             *url (volatile! nil)]
         (set-result! nil)
         (-> (render-svg! source theme)
             (p/then (fn [svg]
                       (when @*active?
                         (let [diagram (.-documentElement (.parseFromString (js/DOMParser.) svg "image/svg+xml"))
                               ;; Mermaid's percentage width would stretch small diagrams to fill the block.
                               width (.. diagram -viewBox -baseVal -width)
                               url (js/URL.createObjectURL (js/Blob. #js [svg] #js {:type "image/svg+xml"}))]
                           (vreset! *url url)
                           (set-result! {:url url
                                         :width (when (pos? width) (js/Math.ceil width))})))))
             (p/catch (fn [error]
                        (when @*active?
                          (set-result! {:error (first (string/split-lines (or (ex-message error) (str error))))})))))
         (fn []
           (vreset! *active? false)
           (when-let [url @*url]
             (js/URL.revokeObjectURL url)))))
     [source theme])
    [:div.ls-mermaid-preview.min-w-0.w-full.px-2.pb-2.pt-6
     (cond
       (:url result)
       [:img.block.h-auto.max-w-full
        {:src (:url result) :width (:width result) :alt (t :editor/mermaid-diagram)}]

       result
       [:div.text-sm.text-muted-foreground {:role "status"}
        [:div (t :editor/mermaid-render-error)]
        [:div.break-words (:error result)]]

       :else
       (ui/loading))]))
