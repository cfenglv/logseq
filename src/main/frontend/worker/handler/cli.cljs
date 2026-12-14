(ns frontend.worker.handler.cli
  "CLI and API server operations for the db worker."
  (:require [frontend.common.thread-api :refer [def-thread-api]]
            [frontend.worker.state :as worker-state]
            [logseq.api.db-based.tools :as api-tools]
            [logseq.cli.common.db-worker :as cli-db-worker]
            [logseq.db.sqlite.export :as sqlite-export]))

(def-thread-api :thread-api/cli-list-properties
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (cli-db-worker/list-properties @conn options)))

(def-thread-api :thread-api/cli-list-tags
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (cli-db-worker/list-tags @conn options)))

(def-thread-api :thread-api/cli-list-pages
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (cli-db-worker/list-pages @conn options)))

(def-thread-api :thread-api/cli-list-tasks
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (cli-db-worker/list-tasks @conn options)))

(def-thread-api :thread-api/cli-list-nodes
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (cli-db-worker/list-nodes @conn options)))

(def-thread-api :thread-api/api-get-page-data
  [repo page-title]
  (let [conn (worker-state/get-datascript-conn repo)]
    (api-tools/get-page-data @conn page-title)))

(def-thread-api :thread-api/api-list-properties
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (api-tools/list-properties @conn options)))

(def-thread-api :thread-api/api-list-tags
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (api-tools/list-tags @conn options)))

(def-thread-api :thread-api/api-list-pages
  [repo options]
  (let [conn (worker-state/get-datascript-conn repo)]
    (api-tools/list-pages @conn options)))

(def-thread-api :thread-api/api-build-upsert-nodes-edn
  [repo ops & [dry-run?]]
  (let [db @(worker-state/get-datascript-conn repo)
        edn-data (api-tools/build-upsert-nodes-edn db ops)]
    (if dry-run?
      (let [txs (sqlite-export/build-import edn-data db {})
            {:keys [error]} (sqlite-export/validate-import-txs txs db {:validate-scope :tx})]
        (when error (throw (ex-info error {}))))
      edn-data)))
