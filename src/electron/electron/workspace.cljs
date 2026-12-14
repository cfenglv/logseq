(ns electron.workspace
  (:require ["path" :as node-path]
            [electron.configs :as configs]
            [electron.db-worker :as worker]
            [electron.utils :as utils]
            [logseq.cli.server :as server]
            [logseq.cli.transport :as transport]))

(defn install! [^js app]
  (let [install (js/require (.join node-path (.getAppPath app) "workspace" "index.cjs"))]
    (install
     (js-obj
      "core" (js-obj "keyword" keyword "get" get "get_in" get-in "hash_map" hash-map
                     "vec" vec "vector" vector "deref" deref "assoc" assoc "uuid" uuid
                     "random_uuid" random-uuid "to_array" to-array "name" name "_EQ_" =
                     "clj__GT_js" clj->js "js__GT_clj" js->clj
                     "add_watch" add-watch "remove_watch" remove-watch)
      "db" (js-obj "manager" worker/manager "ensure_runtime_BANG_" worker/ensure-runtime!
                   "release_runtime_BANG_" worker/release-runtime!)
      "server" (js-obj "list_graph_items" server/list-graph-items "resolve_storage" server/resolve-storage)
      "transport" (js-obj "invoke" transport/invoke)
      "configs" (js-obj "get_item" configs/get-item "set_item_BANG_" configs/set-item!)
      "utils" (js-obj "get_graph_dir" utils/get-graph-dir
                      "_LT_file_content_matches_QMARK_" utils/<file-content-matches?)))))
