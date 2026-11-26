(ns logseq.db-sync.worker.handler.sync
  (:require [clojure.string :as string]
            [datascript.core :as d]
            [lambdaisland.glogi :as log]
            [logseq.db :as ldb]
            [logseq.db-sync.batch :as batch]
            [logseq.db-sync.checksum :as sync-checksum]
            [logseq.db-sync.common :as common]
            [logseq.db-sync.index :as index]
            [logseq.db-sync.protocol :as protocol]
            [logseq.db-sync.snapshot :as snapshot]
            [logseq.db-sync.storage :as storage]
            [logseq.db-sync.tx-sanitize :as tx-sanitize]
            [logseq.db-sync.worker.http :as http]
            [logseq.db-sync.worker.handler.discussion-push :as discussion-push]
            [logseq.db-sync.worker.handler.semantic :as semantic-handler]
            [logseq.db-sync.worker.handler.user-navigation :as navigation-handler]
            [logseq.db-sync.worker.routes.semantic :as semantic-routes]
            [logseq.db-sync.worker.routes.sync :as sync-routes]
            [logseq.db-sync.worker.ws :as ws]
            [logseq.db.common.normalize :as db-normalize]
            [promesa.core :as p]))

(def ^:private snapshot-download-batch-size 10000)
;; (def ^:private snapshot-cache-control "private, max-age=300")
(def ^:private snapshot-content-type "application/transit+json")
(def ^:private snapshot-content-encoding "gzip")
(def ^:private snapshot-uploading-meta-key :snapshot-uploading?)
(def ^:private large-tx-min-items 500)
(def ^:private large-tx-max-chunk-items 500)
(def server-capabilities ["tx-upload-staged-v1"])
;; 10m
;; (def ^:private snapshot-multipart-part-size (* 10 1024 1024))

(defn parse-int [value]
  (when (some? value)
    (let [n (js/parseInt value 10)]
      (when-not (js/isNaN n)
        n))))

(defn- ensure-schema! [^js self]
  (when-not (true? (.-schema-ready self))
    (try
      (storage/init-schema! (.-sql self))
      (catch :default e
        ;; Schema may already exist. If DDL writes are rejected, require every
        ;; exact-once column rather than accepting a partially initialized DO.
        (when-not (storage/schema-ready? (.-sql self))
          (throw e))))
    (set! (.-schema-ready self) true)))

(defn- ensure-conn! [^js self]
  (ensure-schema! self)
  (when-not (.-conn self)
    (set! (.-conn self)
          (storage/open-conn (.-sql self)))))

(defn t-now [^js self]
  (ensure-schema! self)
  (storage/get-t (.-sql self)))

(defn current-checksum [^js self]
  (ensure-conn! self)
  (storage/get-checksum (.-sql self)))

(defn snapshot-upload-finished? [^js self]
  (ensure-schema! self)
  (not= "true" (storage/get-meta (.-sql self) snapshot-uploading-meta-key)))

(defn <ready-for-sync?
  [^js self graph-id]
  (if-not (snapshot-upload-finished? self)
    (p/resolved false)
    (if-let [db (some-> self .-env (aget "DB"))]
      (p/let [graph-ready-for-use? (index/<graph-ready-for-use? db graph-id)]
        (not= false graph-ready-for-use?))
      (p/resolved true))))

(defn- <set-graph-ready-for-use!
  [^js self graph-id graph-ready-for-use?]
  (if-let [db (some-> self .-env (aget "DB"))]
    (p/let [result (index/<graph-ready-for-use-set! db graph-id graph-ready-for-use?)
            meta (some-> result (aget "meta"))
            rows-affected (or (some-> meta (aget "changes"))
                              (some-> meta (aget "rows_written"))
                              (some-> result (aget "changes"))
                              (some-> result (aget "rows_written")))]
      (when (or (nil? result)
                (false? (some-> result (aget "success"))))
        (throw (ex-info "failed to persist graph_ready_for_use"
                        {:type :db-sync/graph-ready-for-use-set-failed
                         :graph-id graph-id
                         :graph-ready-for-use? graph-ready-for-use?
                         :result result})))
      (when (and (number? rows-affected)
                 (<= rows-affected 0))
        (throw (ex-info "graph_ready_for_use update affected no rows"
                        {:type :db-sync/graph-ready-for-use-set-no-rows
                         :graph-id graph-id
                         :graph-ready-for-use? graph-ready-for-use?
                         :rows-affected rows-affected
                         :result result})))
      result)
    (p/rejected (ex-info "missing DB binding for graph_ready_for_use update"
                         {:type :db-sync/missing-db-binding
                          :graph-id graph-id
                          :graph-ready-for-use? graph-ready-for-use?}))))

(defn- import-snapshot-rows!
  [sql table rows]
  (when (seq rows)
    (doseq [batch (batch/rows->insert-batches table rows nil)]
      (let [sql-str (:sql batch)
            args (:args batch)]
        (apply common/sql-exec sql sql-str args)))))

(defn- reset-import!
  [sql]
  (common/sql-exec sql "delete from client_tx_upload_chunks")
  (common/sql-exec sql "delete from client_tx_uploads")
  (common/sql-exec sql "delete from applied_client_txs")
  (common/sql-exec sql "delete from kvs")
  (common/sql-exec sql "delete from tx_log")
  (common/sql-exec sql "delete from sync_meta")
  (storage/set-t! sql 0)
  (storage/set-meta! sql snapshot-uploading-meta-key true))

(defn- graph-id-from-sync-path
  [^js url]
  (let [path (.-pathname url)
        prefix "/sync/"]
    (when (string/starts-with? path prefix)
      (let [rest-path (subs path (count prefix))
            slash-idx (or (string/index-of rest-path "/") -1)
            graph-id (if (neg? slash-idx)
                       rest-path
                       (subs rest-path 0 slash-idx))]
        (when (seq graph-id)
          graph-id)))))

(defn graph-id-from-request [request]
  (let [header-id (.get (.-headers request) "x-graph-id")
        url (js/URL. (.-url request))
        param-id (.get (.-searchParams url) "graph-id")
        graph-id (or header-id param-id (graph-id-from-sync-path url))]
    (when (seq graph-id)
      graph-id)))

;; (defn- snapshot-key [graph-id snapshot-id]
;;   (str graph-id "/" snapshot-id ".snapshot"))

;; (defn- snapshot-url [request graph-id snapshot-id]
;;   (let [url (js/URL. (.-url request))]
;;     (str (.-origin url) "/assets/" graph-id "/" snapshot-id ".snapshot")))

(defn- snapshot-stream-url [request graph-id]
  (let [url (js/URL. (.-url request))]
    (str (.-origin url) "/sync/" graph-id "/snapshot/stream")))

(defn- maybe-decompress-stream [stream encoding]
  (if (and (= encoding snapshot-content-encoding) (exists? js/DecompressionStream))
    (.pipeThrough stream (js/DecompressionStream. "gzip"))
    stream))

(defn- maybe-compress-stream [stream]
  (.pipeThrough stream (js/CompressionStream. snapshot-content-encoding)))

(defn- snapshot-stream-gzip-enabled?
  [^js self]
  (let [v (some-> self .-env (aget "DB_SYNC_SNAPSHOT_STREAM_GZIP"))]
    (cond
      (nil? v) true
      (false? v) false
      (string? v) (not (contains? #{"false" "0" "off" "no"}
                                   (string/lower-case v)))
      :else (boolean v))))

;; (defn- <buffer-stream
;;   [stream]
;;   (p/let [resp (js/Response. stream)
;;           buf (.arrayBuffer resp)]
;;     buf))

;; (defn- ->uint8 [data]
;;   (cond
;;     (instance? js/Uint8Array data) data
;;     (instance? js/ArrayBuffer data) (js/Uint8Array. data)
;;     :else (js/Uint8Array. data)))

;; (defn- concat-uint8 [^js a ^js b]
;;   (cond
;;     (nil? a) b
;;     (nil? b) a
;;     :else
;;     (let [out (js/Uint8Array. (+ (.-byteLength a) (.-byteLength b)))]
;;       (.set out a 0)
;;       (.set out b (.-byteLength a))
;;       out)))

(defn- frame-bytes
  [^js data]
  (let [len (.-byteLength data)
        out (js/Uint8Array. (+ 4 len))
        view (js/DataView. (.-buffer out))]
    (.setUint32 view 0 len false)
    (.set out data 4)
    out))

(defn- fetch-snapshot-kvs-rows
  [sql last-addr limit]
  (let [rows (common/get-sql-rows
              (common/sql-exec sql
                               "select addr, content, addresses from kvs where addr > ? order by addr asc limit ?"
                               last-addr
                               limit))]
    (mapv (fn [row]
            [(aget row "addr")
             (aget row "content")
             (aget row "addresses")])
          rows)))

(defn- snapshot-row-count
  [sql]
  (if-let [row (first (common/get-sql-rows
                       (common/sql-exec sql "select count(*) as row_count from kvs")))]
    (or (aget row "row_count") 0)
    0))

(defn- snapshot-export-stream [^js self]
  (ensure-schema! self)
  (let [sql (.-sql self)
        last-addr (volatile! -1)]
    (js/ReadableStream.
     (clj->js
      {:pull (fn [controller]
               (let [batch (fetch-snapshot-kvs-rows sql @last-addr snapshot-download-batch-size)]
                 (if (empty? batch)
                   (.close controller)
                   (let [payload (snapshot/encode-rows batch)]
                     (vreset! last-addr (first (peek batch)))
                     (.enqueue controller (frame-bytes payload))))))}))))

;; (defn- upload-multipart!
;;   [^js bucket key stream opts]
;;   (p/let [^js upload (.createMultipartUpload bucket key opts)]
;;     (let [reader (.getReader stream)]
;;       (-> (p/loop [buffer nil
;;                    part-number 1
;;                    parts []]
;;             (p/let [chunk (.read reader)]
;;               (if (.-done chunk)
;;                 (cond
;;                   (and buffer (pos? (.-byteLength buffer)))
;;                   (p/let [^js resp (.uploadPart upload part-number buffer)
;;                           parts (conj parts {:partNumber part-number :etag (.-etag resp)})]
;;                     (p/let [_ (.complete upload (clj->js parts))]
;;                       {:ok true}))

;;                   (seq parts)
;;                   (p/let [_ (.complete upload (clj->js parts))]
;;                     {:ok true})

;;                   :else
;;                   (p/let [_ (.abort upload)]
;;                     (.put bucket key (js/Uint8Array. 0) opts)))
;;                 (let [value (.-value chunk)
;;                       buffer (concat-uint8 buffer (->uint8 value))]
;;                   (if (>= (.-byteLength buffer) snapshot-multipart-part-size)
;;                     (let [part (.slice buffer 0 snapshot-multipart-part-size)
;;                           rest-parts (.slice buffer snapshot-multipart-part-size (.-byteLength buffer))]
;;                       (p/let [^js resp (.uploadPart upload part-number part)
;;                               parts (conj parts {:partNumber part-number :etag (.-etag resp)})]
;;                         (p/recur rest-parts (inc part-number) parts)))
;;                     (p/recur buffer part-number parts))))))
;;           (p/catch (fn [error]
;;                      (.abort upload)
;;                      (throw error)))))))

(declare import-snapshot!)
(defn- import-snapshot-stream! [^js self stream reset?]
  (let [reader (.getReader stream)
        reset-pending? (volatile! reset?)
        total-count (volatile! 0)]
    (p/let [buffer nil]
      (p/catch
       (p/loop [buffer buffer]
         (p/let [chunk (.read reader)]
           (if (.-done chunk)
             (let [rows (snapshot/finalize-framed-buffer buffer)
                   rows-count (count rows)
                   reset? (and @reset-pending? true)]
               (when (or reset? (seq rows))
                 (import-snapshot! self rows reset?)
                 (vreset! reset-pending? false))
               (vswap! total-count + rows-count)
               @total-count)
             (let [value (.-value chunk)
                   {:keys [rows buffer]} (snapshot/parse-framed-chunk buffer value)
                   rows-count (count rows)
                   reset? (boolean (and @reset-pending? (seq rows)))]
               (when (seq rows)
                 (import-snapshot! self rows reset?)
                 (vreset! reset-pending? false))
               (vswap! total-count + rows-count)
               (p/recur buffer)))))
       (fn [error]
         (throw error))))))

(defn pull-response [^js self since]
  (let [sql (.-sql self)
        txs (storage/fetch-tx-since sql since)
        checksum (current-checksum self)]
    (cond-> {:type "pull/ok"
             :t (t-now self)
             :capabilities server-capabilities
             :txs txs}
      (string? checksum) (assoc :checksum checksum))))

(defn- block-uuid-lookup-ref
  [entity-id]
  (when (and (sequential? entity-id)
             (= :block/uuid (first entity-id))
             (uuid? (second entity-id)))
    (second entity-id)))

(defn- missing-block-uuids-from-error
  [error]
  (loop [e error
         result []]
    (if e
      (let [missing-uuid (block-uuid-lookup-ref (:entity-id (ex-data e)))]
        (recur (ex-cause e)
               (cond-> result
                 missing-uuid (conj missing-uuid))))
      (-> result distinct vec))))

(defn- retryable-tx-error?
  [error]
  (loop [current-error error]
    (if current-error
      (let [data (ex-data current-error)]
        ;; Data errors need repair, not repeated uploads. Preserve unknown
        ;; failures in the outbox because storage can fail after any write.
        (if (or (:error data)
                (contains? data :errors)
                (= :db-sync/empty-delete-tx (:type data)))
          false
          (recur (ex-cause current-error))))
      true)))

(def ^:private delete-outliner-ops
  #{:delete-blocks
    :delete-page})

(defn- request-context->tx-meta
  [{:keys [graph-id client-revision username]}]
  (cond-> {}
    graph-id (assoc :graph-id graph-id)
    client-revision (assoc :client-revision client-revision)
    username (assoc :username username)))

(defn- tempid?
  [value]
  (or (and (integer? value) (neg? value))
      (string? value)))

(defn- ref-attr?
  [db attr]
  (= :db.type/ref (:db/valueType (d/entity db attr))))

(defn- cardinality-many-attr?
  [db attr]
  (= :db.cardinality/many
     (or (get-in (d/schema db) [attr :db/cardinality])
         (:db/cardinality (d/entity db attr)))))

(defn- replaced-value-attrs
  "The [entity attr] pairs whose cardinality-one value the tx retracts on an
  existing entity. Each chunk is applied as its own transaction, so such a
  retract sent ahead of the add of the new value can leave the entity without
  a required attribute and be rejected."
  [db tx-data]
  (into #{}
        (keep (fn [item]
                (when (and (vector? item)
                           (= :db/retract (first item))
                           (<= 4 (count item)))
                  (let [[_op entity attr] item]
                    (when (and (not (tempid? entity))
                               (not (cardinality-many-attr? db attr)))
                      [entity attr])))))
        tx-data))

(defn- tx-item-group-keys
  "Keys of the groups a tx item belongs to. Items sharing a key stay in one
  chunk: those of a tempid, which resolves within a transaction, and the
  retract and adds of a value in `replaced`."
  [db replaced item]
  (cond
    (and (map? item) (tempid? (:db/id item)))
    #{(:db/id item)}

    (and (vector? item)
         (contains? #{:db/add :db/retract :db/cas :db.fn/cas} (first item))
         (<= 4 (count item)))
    (let [[op entity attr value] item]
      (cond-> #{}
        (tempid? entity)
        (conj entity)
        (and (ref-attr? db attr)
             (tempid? value))
        (conj value)
        (and (contains? #{:db/add :db/retract} op)
             (contains? replaced [entity attr]))
        (conj [::value-replacement entity attr])))

    (and (vector? item)
         (contains? #{:db/retractEntity :db.fn/retractEntity} (first item))
         (= 2 (count item))
         (tempid? (second item)))
    #{(second item)}

    :else
    #{}))

(defn- merge-ranges
  [ranges]
  (loop [remaining (sort-by first ranges)
         merged []]
    (if-let [[start end] (first remaining)]
      (if-let [[prev-start prev-end] (peek merged)]
        (if (<= start prev-end)
          (recur (next remaining)
                 (conj (pop merged) [prev-start (max prev-end end)]))
          (recur (next remaining)
                 (conj merged [start end])))
        (recur (next remaining) [[start end]]))
      merged)))

(defn- group-range-by-start
  [db tx-data]
  (let [replaced (replaced-value-attrs db tx-data)
        ranges-by-key
        (reduce-kv
         (fn [acc idx item]
           (reduce (fn [acc* group-key]
                     (update acc* group-key
                             (fn [[start end]]
                               [(if (some? start) (min start idx) idx)
                                (if (some? end) (max end idx) idx)])))
                   acc
                   (tx-item-group-keys db replaced item)))
         {}
         tx-data)]
    (into {} (map (fn [[start end]] [start end])
                  (merge-ranges (vals ranges-by-key))))))

(defn- next-ordered-tx-group
  [tx-data range-by-start idx]
  (if-let [end (get range-by-start idx)]
    [(inc end) (subvec tx-data idx (inc end))]
    [(inc idx) [(nth tx-data idx)]]))

(defn- add-group-to-chunk
  [items group]
  (into items group))

(defn- reduce-ordered-tx-chunks
  [db f init tx-data]
  (let [tx-data (vec tx-data)
        item-count (count tx-data)
        range-by-start (group-range-by-start db tx-data)]
    (loop [idx 0
           chunk []
           acc init]
      (if (< idx item-count)
        (let [[next-idx group] (next-ordered-tx-group tx-data range-by-start idx)
              next-count (+ (count chunk) (count group))]
          (if (and (seq chunk)
                   (> next-count large-tx-max-chunk-items))
            (recur idx [] (f acc chunk))
            (recur next-idx (add-group-to-chunk chunk group) acc)))
        (cond-> acc
          (seq chunk) (f chunk))))))

(defn- large-tx?
  [tx-data]
  (>= (count tx-data) large-tx-min-items))

(defn- import-snapshot! [^js self rows reset?]
  (let [sql (.-sql self)]
    (ensure-schema! self)
    (when reset?
      (set! (.-conn self) nil))
    (storage/with-sql-transaction!
     sql
     (fn []
       (when reset?
         (reset-import! sql))
       (import-snapshot-rows! sql "kvs" rows)))))

(defn- apply-client-tx-meta
  [request-context {:keys [outliner-op tx-id]}]
  (cond-> (merge {:op :apply-client-tx}
                 (request-context->tx-meta request-context))
    outliner-op
    (assoc :outliner-op outliner-op)
    tx-id
    (assoc :tx-id tx-id)
    (= outliner-op :db-migrate)
    (assoc :db-migrate? true
           :skip-validate-db? true)))

(defn- tx-entry-identity
  [{:keys [tx tx-id logical-tx-id upload-session-id chunk-index chunk-final?
           outliner-op]
    :as tx-entry}]
  (let [chunk-metadata? (some #(contains? tx-entry %)
                              [:logical-tx-id :upload-session-id
                               :chunk-index :chunk-next-index :chunk-final?])]
    (cond
      chunk-metadata?
      (do
        (when-not (and (string? tx)
                       (uuid? logical-tx-id)
                       (string? upload-session-id)
                       (boolean (re-matches #"[0-9a-f]{64}" upload-session-id))
                       (integer? chunk-index)
                       (not (neg? chunk-index))
                       (not (contains? tx-entry :chunk-next-index))
                       (boolean? chunk-final?)
                       (keyword? outliner-op)
                       (= tx-id
                          (protocol/tx-chunk-id
                           logical-tx-id upload-session-id
                           chunk-index chunk-final?)))
          (throw (ex-info "invalid tx chunk identity"
                          (cond-> {:type :db-sync/invalid-tx-chunk-identity}
                            tx-id (assoc :failed-tx-id tx-id)))))
        (str "chunk/" logical-tx-id "/" upload-session-id "/" chunk-index))

      tx-id
      (str "tx/" tx-id)

      :else
      nil)))

(defn- tx-entry-payload-digest
  [{:keys [outliner-op tx] :as tx-entry}]
  (if (:logical-tx-id tx-entry)
    (protocol/tx-wire-payload-digest tx-entry)
    (protocol/tx-payload-digest outliner-op (protocol/transit->tx tx))))

(defn- duplicate-tx-entry
  [prepared]
  (let [seen-identities (volatile! #{})
        seen-upload-logical-ids (volatile! #{})
        duplicate (volatile! nil)]
    (doseq [entry prepared
            :while (nil? @duplicate)]
      (let [identity (::batch-identity entry)
            logical-tx-id (when (::upload? entry) (:logical-tx-id entry))]
        (if (or (and identity (contains? @seen-identities identity))
                (and logical-tx-id
                     (contains? @seen-upload-logical-ids logical-tx-id)))
          (vreset! duplicate entry)
          (do
            (when identity
              (vswap! seen-identities conj identity))
            (when logical-tx-id
              (vswap! seen-upload-logical-ids conj logical-tx-id))))))
    @duplicate))

(defn- prepare-tx-batch
  [sql tx-entries]
  (let [prepared (mapv (fn [tx-entry]
                         (let [identity (tx-entry-identity tx-entry)
                               upload? (contains? tx-entry :logical-tx-id)]
                           (cond-> (assoc tx-entry
                                          ::payload-digest (tx-entry-payload-digest tx-entry)
                                          ::batch-identity identity
                                          ::upload? upload?)
                             (and identity (not upload?))
                             (assoc ::identity identity))))
                       tx-entries)
        identities (into [] (keep ::identity) prepared)
        persisted (storage/applied-client-tx-records sql identities)
        duplicate-entry (duplicate-tx-entry prepared)
        conflict-entry
        (some (fn [{:keys [tx-id] :as entry}]
                (let [identity (::identity entry)
                      previous-digest (get persisted identity)]
                  (when (and identity previous-digest
                             (not= previous-digest (::payload-digest entry)))
                    {:tx-id tx-id})))
              prepared)
        validation-error
        (cond
          duplicate-entry
          {:message "duplicate tx identity in batch"
           :type :db-sync/duplicate-tx-identity
           :failed-tx-id (:tx-id duplicate-entry)}

          conflict-entry
          {:message "tx identity payload conflict"
           :type :db-sync/tx-identity-conflict
           :failed-tx-id (:tx-id conflict-entry)})]
    {:tx-entries prepared
     :applied-identities (set (keys persisted))
     :validation-error validation-error}))

(defn- apply-large-tx-entry!
  [self conn tx-data {:keys [tx-id outliner-op] :as tx-entry} request-context]
  (let [db-before @conn
        tx-meta (apply-client-tx-meta request-context {:outliner-op outliner-op :tx-id tx-id})
        sql (when self (.-sql ^js self))
        prev-t (when sql (storage/get-t sql))
        prev-checksum (when sql (storage/get-checksum sql))
        staged-upload-final? (::staged-upload-final? tx-entry)
        logical-tx-data (volatile! [])
        chunk-count (volatile! 0)]
    (log/info :db-sync/apply-large-tx-entry-start
              {:graph-id (:graph-id request-context)
               :tx-id tx-id
               :outliner-op outliner-op
               :tx-count (count tx-data)
               :max-chunk-items large-tx-max-chunk-items})
    (try
      (when sql
        (d/listen! conn ::large-logical-tx-checksum
                   (fn [{:keys [tx-data]}]
                     (vswap! logical-tx-data into tx-data))))
      (try
        ((if sql
           #(storage/with-sql-transaction! sql %)
           (fn [f] (f)))
         (fn []
           (reduce-ordered-tx-chunks
            db-before
            (fn [_ chunk]
              (vswap! chunk-count inc)
              (ldb/transact! conn
                             chunk
                             (cond-> tx-meta
                               sql
                               (assoc :db-sync/skip-checksum-update? true)
                               (and sql staged-upload-final?)
                               (assoc :db-sync/skip-tx-log? true)))
              nil)
            nil
            tx-data)
           (when sql
             (when staged-upload-final?
               (let [new-t (inc prev-t)
                     normalized-data (->> @logical-tx-data
                                          (db-normalize/normalize-tx-data
                                           @conn db-before)
                                          vec)]
                 (storage/append-tx! sql new-t
                                     (common/write-transit normalized-data)
                                     (common/now-ms) outliner-op tx-id)
                 (storage/set-t! sql new-t)))
             (storage/set-checksum!
              sql
              (sync-checksum/update-checksum
               prev-checksum
               {:db-before db-before
                :db-after @conn
                :tx-data @logical-tx-data}))
             (storage/record-applied-client-tx!
              sql (::identity tx-entry) (::payload-digest tx-entry)))))
        (finally
          (when sql
            (d/unlisten! conn ::large-logical-tx-checksum))))
      (log/info :db-sync/apply-large-tx-entry-done
                {:graph-id (:graph-id request-context)
                 :tx-id tx-id
                 :outliner-op outliner-op
                 :tx-count (count tx-data)
                 :chunk-count @chunk-count})
      true
      (catch :default error
        (log/info :db-sync/apply-large-tx-entry-failed
                  {:graph-id (:graph-id request-context)
                   :tx-id tx-id
                   :outliner-op outliner-op
                   :tx-count (count tx-data)
                   :chunk-count @chunk-count})
        (throw error)))))

(defn- upload-state-error
  [type tx-entry message]
  (ex-info message
           (cond-> {:type type}
             (:tx-id tx-entry) (assoc :failed-tx-id (:tx-id tx-entry)))))

(defn- require-contiguous-upload!
  [tx-entry chunks]
  (loop [expected-index 0
         remaining chunks]
    (if-let [{:keys [chunk-index]} (first remaining)]
      (if (= expected-index chunk-index)
        (recur (inc expected-index) (next remaining))
        (throw (upload-state-error
                :db-sync/upload-session-corrupt tx-entry
                "stored upload chunk ordinals are not contiguous")))
      expected-index)))

(defn- ensure-client-upload-session!
  [sql {:keys [logical-tx-id upload-session-id chunk-index chunk-final?
               outliner-op] :as tx-entry}]
  (let [existing (storage/client-tx-upload sql logical-tx-id)]
    (cond
      (nil? existing)
      (do
        (when (or (not (zero? chunk-index)) chunk-final?)
          (throw (upload-state-error
                  (if chunk-final?
                    :db-sync/upload-session-final-first
                    :db-sync/upload-session-out-of-order)
                  tx-entry
                  "upload session must start with a nonfinal chunk at index zero")))
        (storage/start-client-tx-upload!
         sql logical-tx-id upload-session-id outliner-op)
        (storage/client-tx-upload sql logical-tx-id))

      (= "completed" (:status existing))
      (if (and (= upload-session-id (:session-id existing))
               chunk-final?
               (= chunk-index (:final-index existing))
               (= (::payload-digest tx-entry) (:final-wire-digest existing)))
        (assoc existing :completed-retry? true)
        (throw (upload-state-error
                :db-sync/upload-session-completed tx-entry
                "logical upload is already completed")))

      (not= upload-session-id (:session-id existing))
      (do
        (when (or (not (zero? chunk-index)) chunk-final?)
          (throw (upload-state-error
                  :db-sync/upload-session-mismatch tx-entry
                  "replacement upload session must restart at index zero")))
        (storage/replace-client-tx-upload!
         sql logical-tx-id (:session-id existing) upload-session-id outliner-op)
        (storage/client-tx-upload sql logical-tx-id))

      (not= outliner-op (:outliner-op existing))
      (throw (upload-state-error
              :db-sync/upload-session-metadata-conflict tx-entry
              "upload outliner operation changed within one session"))

      :else
      existing)))

(defn- allowed-empty-upload?
  [sql {:keys [logical-tx-id upload-session-id chunk-index chunk-final?]
        :as tx-entry}]
  (let [existing (storage/client-tx-upload sql logical-tx-id)]
    (and (= upload-session-id (:session-id existing))
         chunk-final?
         (pos? chunk-index)
         (or (and (= "active" (:status existing))
                  (= chunk-index (:next-index existing)))
             (and (= "completed" (:status existing))
                  (= chunk-index (:final-index existing))
                  (= (::payload-digest tx-entry)
                     (:final-wire-digest existing)))))))

(declare apply-tx-entry!)

(defn- apply-upload-chunk!
  [self conn {:keys [logical-tx-id upload-session-id chunk-index chunk-final?
                     outliner-op tx] :as tx-entry}
   request-context]
  (let [sql (.-sql ^js self)
        db-before @conn]
    (try
      (storage/with-sql-transaction!
       sql
       (fn []
         (let [tx-data (protocol/transit->tx tx)
               _ (when (and (empty? tx-data)
                            (not (allowed-empty-upload? sql tx-entry)))
                   (throw (upload-state-error
                           :db-sync/invalid-empty-upload-chunk tx-entry
                           "empty upload chunk is not an allowed final terminator")))
               session (ensure-client-upload-session! sql tx-entry)]
           (if (:completed-retry? session)
             false
             (let [wire-digest (::payload-digest tx-entry)
                   stored (storage/client-tx-upload-chunk
                           sql upload-session-id chunk-index)]
               (cond
                 stored
                 (if (= wire-digest (:wire-digest stored))
                   false
                   (throw (upload-state-error
                           :db-sync/upload-chunk-payload-conflict tx-entry
                           "upload chunk identity was reused with different wire content")))

                 (not= chunk-index (:next-index session))
                 (throw (upload-state-error
                         :db-sync/upload-session-out-of-order tx-entry
                         "upload chunk is not the next contiguous ordinal"))

                 (and chunk-final? (zero? chunk-index))
                 (throw (upload-state-error
                         :db-sync/upload-session-final-first tx-entry
                         "final chunk cannot start a split upload"))

                 :else
                 (do
                   (storage/append-client-tx-upload-chunk!
                    sql upload-session-id chunk-index tx wire-digest
                    (count tx-data))
                   (if-not chunk-final?
                     false
                     (let [chunks (storage/client-tx-upload-chunks
                                   sql upload-session-id)
                           next-index (require-contiguous-upload! tx-entry chunks)
                           _ (when-not (= next-index (inc chunk-index))
                               (throw (upload-state-error
                                       :db-sync/upload-session-corrupt tx-entry
                                       "final upload ordinal does not match stored chunks")))
                           full-tx-data (into []
                                              (mapcat (comp protocol/transit->tx :tx))
                                              chunks)
                           completed-digest
                           (protocol/tx-upload-completed-digest
                            outliner-op (mapv :wire-digest chunks))
                           apply-entry (-> tx-entry
                                           (assoc :tx-id logical-tx-id
                                                  ::decoded-tx-data full-tx-data
                                                  ::identity (str "upload/" logical-tx-id)
                                                  ::payload-digest completed-digest
                                                  ::staged-upload-final? true)
                                           (dissoc ::upload?))
                           applied? (apply-tx-entry!
                                     self conn apply-entry request-context)]
                       (storage/complete-client-tx-upload!
                        sql logical-tx-id upload-session-id chunk-index
                        wire-digest completed-digest)
                       applied?)))))))))
      (catch :default error
        (reset! conn db-before)
        (throw error)))))

(defn- sanitize-tx-entry
  [db {:keys [tx outliner-op] :as tx-entry}]
  (let [input-tx-data (or (::decoded-tx-data tx-entry)
                        (protocol/transit->tx tx))
        tx-data (tx-sanitize/sanitize-tx db
                                         input-tx-data
                                         {:drop-missing-retract-ops? (or (= outliner-op :fix)
                                                                         (contains? delete-outliner-ops outliner-op))
                                          :drop-ops-targeting-retracted-entities? (contains? delete-outliner-ops
                                                                                             outliner-op)
                                          :retract-touched-descendants? (contains? delete-outliner-ops outliner-op)})]
    {:input-tx-data input-tx-data
     :tx-data tx-data
     :tx-entry tx-entry}))

(defn- confirm-empty-tx!
  [sql {:keys [tx-id outliner-op]}]
  (when tx-id
    (let [new-t (inc (storage/get-t sql))]
      (storage/append-tx! sql new-t (protocol/tx->transit []) (common/now-ms) outliner-op tx-id)
      (storage/set-t! sql new-t)
      true)))

(defn- apply-tx-entry!
  ([conn tx-entry]
   (apply-tx-entry! nil conn tx-entry nil))
  ([self conn {:keys [outliner-op] :as tx-entry} request-context]
   (let [db-before @conn
         sql (when self (.-sql ^js self))
         apply-entry (fn []
                       (let [{:keys [input-tx-data tx-data]} (sanitize-tx-entry db-before tx-entry)
                             t-before (when sql (storage/get-t sql))
                             large? (and (not= outliner-op :db-migrate) (large-tx? tx-data))
                             applied? (if (seq tx-data)
                                        (if large?
                                          (apply-large-tx-entry! self conn tx-data tx-entry request-context)
                                          (do
                                            (ldb/transact! conn tx-data (apply-client-tx-meta request-context tx-entry))
                                            true))
                                        (if (and (contains? delete-outliner-ops outliner-op)
                                                 (empty? input-tx-data))
                                          (throw (ex-info "delete tx input is empty"
                                                          {:type :db-sync/empty-delete-tx
                                                           :outliner-op outliner-op}))
                                          false))]
                         (when (and sql (not large?))
                            (storage/record-applied-client-tx!
                             sql (::identity tx-entry) (::payload-digest tx-entry)))
                         ;; A successful no-op also needs a durable confirmation after a lost response.
                         (if (and sql (= t-before (storage/get-t sql)))
                           (boolean (confirm-empty-tx! sql tx-entry))
                           applied?)))]
     (try
       (if sql
         (storage/with-sql-transaction! sql apply-entry)
         (apply-entry))
       (catch :default e
         (reset! conn db-before)
         ;; Rebase/fix txs are inferred from history and can become stale after remote deletes.
         (if (and (contains? #{:rebase :fix} outliner-op)
                  (= :entity-id/missing (:error (ex-data e))))
           (do
             (log/warn :db-sync/drop-stale-rebase-tx
                       {:outliner-op outliner-op :tx (:tx tx-entry) :error (str e)})
             (if sql
               (boolean (storage/with-sql-transaction!
                         sql
                         #(do (storage/record-applied-client-tx!
                               sql (::identity tx-entry) (::payload-digest tx-entry))
                              (confirm-empty-tx! sql tx-entry))))
               false))
           (throw e)))))))

(defn- apply-tx! [^js self tx-entries applied-identities request-context]
  (let [sql (.-sql self)]
    (ensure-conn! self)
    (let [conn (.-conn self)
          env (.-env self)
          {:keys [account graph-id]} request-context
          push? (and account env (discussion-push/enabled? env))
          apply-entry (fn [entry]
                        (if-not push?
                          (apply-tx-entry! self conn entry request-context)
                          (let [events (volatile! [])]
                            (d/listen! conn ::discussion-push
                                       (fn [{:keys [db-before db-after tx-data]}]
                                         (vswap! events into
                                                 (discussion-push/event-routes db-before db-after tx-data account))))
                            (try
                              (let [applied? (apply-tx-entry! self conn entry request-context)]
                                (when-let [queue (discussion-push/<queue-events! env graph-id account @events)]
                                  (.waitUntil (.-state self)
                                              (p/catch queue (fn [_]
                                                               (log/warn :db-sync/discussion-push-queue-failed
                                                                         {:graph-id graph-id})))))
                                applied?)
                              (finally (d/unlisten! conn ::discussion-push))))))]
      (loop [remaining tx-entries
             applied? false
             successful-tx-ids []]
        (if-let [tx-entry (first remaining)]
          (let [tx-id (:tx-id tx-entry)
                already-applied? (contains? applied-identities (::identity tx-entry))
                applied-entry? (if already-applied?
                                 false
                                 (try
                                   (boolean
                                    (if (::upload? tx-entry)
                                      (apply-upload-chunk!
                                       self conn tx-entry request-context)
                                      (apply-entry tx-entry)))
                                   (catch :default e
                                   (log/error :db-sync/transact-failed e)
                                   (let [missing-block-uuids (missing-block-uuids-from-error e)]
                                     (throw (ex-info "tx entry apply failed"
                                                     (cond-> {:type :db-sync/tx-entry-failed
                                                              :successful-tx-ids successful-tx-ids}
                                                       tx-id (assoc :failed-tx-id tx-id)
                                                       (seq missing-block-uuids)
                                                       (assoc :missing-block-uuids missing-block-uuids))
                                                     e))))))
                next-successful-tx-ids (cond-> successful-tx-ids
                                         tx-id (conj tx-id))]
            (recur (next remaining)
                   (or applied? applied-entry?)
                   next-successful-tx-ids))
          (let [new-t (storage/get-t sql)]
            {:t new-t
             :applied? applied?
             :successful-tx-ids successful-tx-ids}))))))

(defn handle-tx-batch!
  ([^js self sender txs t-before]
   (handle-tx-batch! self sender txs t-before nil))
  ([^js self sender txs t-before request-context]
   (let [current-t (t-now self)]
     (cond
       (not (snapshot-upload-finished? self))
       {:type "tx/reject"
        :reason "snapshot upload in progress"
        :t current-t}

       (or (not (number? t-before)) (neg? t-before))
       {:type "tx/reject"
        :reason "invalid t-before"}

       (not= t-before current-t)
       {:type "tx/reject"
        :reason "stale"
        :t current-t}

       :else
       (if (seq txs)
         (try
           (let [{:keys [tx-entries applied-identities validation-error]}
                 (prepare-tx-batch (.-sql self) txs)]
             (if validation-error
               (let [checksum (current-checksum self)]
                 (cond-> {:type "tx/reject"
                          :reason "db transact failed"
                          :error-detail (:message validation-error)
                          :t current-t}
                   (:failed-tx-id validation-error)
                   (assoc :failed-tx-id (:failed-tx-id validation-error))
                   (string? checksum) (assoc :checksum checksum)))
               (let [{:keys [t applied?]}
                     (apply-tx! self tx-entries applied-identities request-context)
                     checksum (current-checksum self)]
                 (when applied?
                   ;; Broadcast once per processed batch after tx-log/checksum settle.
                   (ws/broadcast! self sender {:type "changed" :t t}))
                 (cond-> {:type "tx/batch/ok"
                          :t-before t-before
                          :t t
                          :txs (storage/fetch-tx-since (.-sql self) t-before)}
                   (string? checksum) (assoc :checksum checksum)))))
           (catch :default e
             (let [new-t (t-now self)
                   checksum (current-checksum self)
                   {:keys [successful-tx-ids failed-tx-id missing-block-uuids]}
                   (ex-data e)]
               (log/error :db-sync/transact-failed e)
               (when (> new-t current-t)
                 ;; Broadcast once when partial batch writes advanced the graph.
                 (ws/broadcast! self sender {:type "changed" :t new-t}))
               (cond-> {:type "tx/reject"
                        :reason "db transact failed"
                        :retryable (retryable-tx-error? e)
                        :error-detail (str e)
                        :t new-t}
                 (seq successful-tx-ids) (assoc :success-tx-ids successful-tx-ids)
                 failed-tx-id (assoc :failed-tx-id failed-tx-id)
                 (seq missing-block-uuids) (assoc :missing-block-uuids missing-block-uuids)
                 (string? checksum) (assoc :checksum checksum)))))
         {:type "tx/reject"
          :reason "empty tx data"})))))

(defn- handle-sync-pull
  [^js self ^js url]
  (let [raw-since (.get (.-searchParams url) "since")
        since (if (some? raw-since) (parse-int raw-since) 0)
        graph-id (.get (.-searchParams url) "graph-id")]
    (if (or (and (some? raw-since) (not (number? since))) (neg? since))
      (http/bad-request "invalid since")
      (p/let [ready-for-sync? (<ready-for-sync? self graph-id)]
        (if-not ready-for-sync?
          (http/error-response "graph not ready" 409)
          (http/json-response :sync/pull (pull-response self since)))))))

(defn- normalize-diagnostic-block
  [{:keys [block/uuid block/parent block/page block/order] :as block}]
  (cond-> block
    uuid (assoc :block/uuid (str uuid))
    parent (assoc :block/parent (str parent))
    page (assoc :block/page (str page))
    order (assoc :block/order order)))

(defn- reconcile-checksum-if-current!
  [^js self graph-id captured-t captured-anchor recomputed]
  (let [current-t (t-now self)
        current-anchor (current-checksum self)]
    (when-not (and (= captured-t current-t)
                   (= captured-anchor current-anchor))
      (throw
       (ex-info
        "Checksum diagnostics observation changed during recomputation"
        {:type :db-sync/checksum-diagnostics-observation-changed
         :graph-id graph-id
         :captured-t captured-t
         :current-t current-t})))
    (storage/set-checksum! (.-sql self) recomputed)
    ;; Diagnostics can replace a legacy derived anchor without a new tx.
    ;; Refresh peers through the existing metadata boundary so they do not
    ;; retain the old checksum until another edit or reconnect.
    (ws/broadcast! self nil {:type "hello"
                            :t current-t
                            :checksum recomputed
                            :capabilities server-capabilities})))

(defn- <checksum-diagnostics-response
  [^js self graph-id include-blocks?]
  (ensure-conn! self)
  (let [db @(.-conn self)
        remote-t (t-now self)
        stored-legacy-anchor (current-checksum self)
        diagnostics (when include-blocks?
                      (sync-checksum/recompute-checksum-diagnostics db))]
    (p/let [recomputed (if diagnostics
                         (:checksum diagnostics)
                         (sync-checksum/<recompute-checksum db))]
      (let [stale-anchor? (and stored-legacy-anchor
                               (not= stored-legacy-anchor recomputed))
            ;; The stored legacy anchor is derived metadata over the immutable
            ;; tx log. When it disagrees with a fresh recomputation, the stored
            ;; value is stale (e.g. written under an earlier checksum rule).
            ;; Reconcile it only while the captured t/checksum pair is still
            ;; current. The recompute yields, so a newer transaction may have
            ;; already installed a newer anchor.
            _ (when stale-anchor?
                (reconcile-checksum-if-current!
                 self graph-id remote-t stored-legacy-anchor recomputed))
            legacy-anchor (if stale-anchor?
                            recomputed
                            (or stored-legacy-anchor recomputed))
            checkpoint-identity
            (str "sync-do-checkpoint-v1:" graph-id ":" remote-t ":" legacy-anchor)
            metadata-proof
            (str "authenticated-diagnostics-v1:" graph-id ":" remote-t ":"
                 legacy-anchor ":" recomputed)]
        (-> (or diagnostics {:checksum recomputed})
            (assoc :checksum recomputed
                   :t remote-t
                   :legacy-anchor legacy-anchor
                   :server-recomputed-checksum recomputed
                   :server-checkpoint-identity checkpoint-identity
                   :metadata-proof metadata-proof)
            (cond-> include-blocks?
              (update :blocks (fn [blocks]
                                (mapv normalize-diagnostic-block blocks)))))))))

(defn- handle-sync-checksum-diagnostics
  [^js self request]
  (let [graph-id (graph-id-from-request request)
        url (js/URL. (.-url request))
        proof-only? (= "true" (.get (.-searchParams url) "proof-only"))]
    (if (not (seq graph-id))
      (http/bad-request "missing graph id")
      (p/let [ready-for-sync? (<ready-for-sync? self graph-id)]
        (if-not ready-for-sync?
          (http/error-response "graph not ready" 409)
          (p/let [response (<checksum-diagnostics-response
                            self graph-id (not proof-only?))]
            (http/json-response :sync/checksum-diagnostics response)))))))

(defn- handle-sync-snapshot-stream
  [^js self request]
  (let [graph-id (graph-id-from-request request)]
    (if (not (seq graph-id))
      (http/bad-request "missing graph id")
      (let [gzip? (and (snapshot-stream-gzip-enabled? self)
                       (exists? js/CompressionStream))
            stream (cond-> (snapshot-export-stream self)
                     gzip?
                     (maybe-compress-stream))
            row-count (snapshot-row-count (.-sql self))
            headers (cond-> {"content-type" snapshot-content-type}
                      gzip?
                      (assoc "content-encoding" snapshot-content-encoding))]
        (js/Response. stream
                      #js {:status 200
                           :headers (js/Object.assign
                                     (clj->js headers)
                                     #js {"x-snapshot-row-count" (str row-count)}
                                     (common/cors-headers))})))))

(defn- handle-sync-snapshot-download
  [^js self request]
  (let [graph-id (graph-id-from-request request)]
    (cond
      (not (seq graph-id))
      (http/bad-request "missing graph id")

      :else
      (p/let [ready-for-sync? (<ready-for-sync? self graph-id)]
        (if-not ready-for-sync?
          (http/error-response "graph not ready" 409)
          (let [key (str "stream/" graph-id ".snapshot")
                url (snapshot-stream-url request graph-id)
                content-encoding (when (and (snapshot-stream-gzip-enabled? self)
                                            (exists? js/CompressionStream))
                                   snapshot-content-encoding)]
            (http/json-response :sync/snapshot-download
                                (cond-> {:ok true
                                         :t (t-now self)
                                         :key key
                                         :url url}
                                  content-encoding
                                  (assoc :content-encoding content-encoding)))))))))

(defn- handle-sync-admin-reset
  [^js self]
  (let [^js state (.-state self)
        ^js storage (.-storage state)
        delete-all (.-deleteAll storage)
        delete-alarm (.-deleteAlarm storage)
        finish-reset! (fn [schema-ready?]
                        (set! (.-schema-ready self) schema-ready?)
                        (set! (.-conn self) nil)
                        (doseq [^js ws (.getWebSockets state)]
                          (.close ws 1000 "graph deleted"))
                        (http/json-response :sync/admin-reset {:ok true}))]
    (p/let [_ (when (fn? delete-alarm)
                (.deleteAlarm storage))]
      (if (fn? delete-all)
        (p/let [_ (.deleteAll storage)]
          (finish-reset! false))
        (do
          (storage/with-sql-transaction!
           (.-sql self)
           (fn []
             (common/sql-exec (.-sql self) "drop table if exists kvs")
             (common/sql-exec (.-sql self) "drop table if exists tx_log")
             (common/sql-exec (.-sql self) "drop table if exists applied_client_txs")
             (common/sql-exec (.-sql self) "drop table if exists client_tx_upload_chunks")
             (common/sql-exec (.-sql self) "drop table if exists client_tx_uploads")
             (common/sql-exec (.-sql self) "drop table if exists sync_meta")
             (storage/init-schema! (.-sql self))))
          (finish-reset! true))))))

(defn- handle-sync-tx-batch
  [^js self request]
  (.then (common/read-json request)
         (fn [result]
           (if (nil? result)
             (http/bad-request "missing body")
             (let [body (js->clj result :keywordize-keys true)
                   body (http/coerce-http-request :sync/tx-batch body)
                   graph-id (graph-id-from-request request)]
               (if (nil? body)
                 (http/bad-request "invalid tx")
                 (let [{:keys [client-revision txs t-before]} body
                       t-before (parse-int t-before)]
                   (if (sequential? txs)
                     (p/let [ready-for-sync? (<ready-for-sync? self graph-id)]
                       (if-not ready-for-sync?
                         (http/error-response "graph not ready" 409)
                         (http/json-response :sync/tx-batch
                                             (handle-tx-batch! self nil txs t-before
                                                               {:graph-id graph-id
                                                                :account (.get (.-headers request) "x-logseq-sync-account")
                                                                :client-revision client-revision}))))
                     (http/bad-request "invalid tx")))))))))

(defn- parse-reset-param
  [value]
  (if (nil? value)
    true
    (not (contains? #{"false" "0"} value))))

(defn- parse-finished-param
  [value]
  (contains? #{"true" "1"} value))

(defn- sqlite-too-big-error?
  [error]
  (let [message (-> (or (ex-message error)
                        (some-> error .-message)
                        (str error))
                    string/lower-case)]
    (or (string/includes? message "sqlite_toobig")
        (string/includes? message "string or blob too big")
        (string/includes? message "statement too long"))))

(defn- handle-sync-snapshot-upload
  [^js self request url]
  (let [graph-id (graph-id-from-request request)
        reset-param (.get (.-searchParams url) "reset")
        reset? (parse-reset-param reset-param)
        finished-param (.get (.-searchParams url) "finished")
        finished? (parse-finished-param finished-param)
        checksum-param (.get (.-searchParams url) "checksum")
        req-encoding (.get (.-headers request) "content-encoding")]
    (cond
      (not (seq graph-id))
      (http/bad-request "missing graph id")

      (nil? (.-body request))
      (http/bad-request "missing body")

      :else
      (let [stream (.-body request)
            encoding (or req-encoding "")]
        (if (and (= encoding snapshot-content-encoding)
                 (not (exists? js/DecompressionStream)))
          (http/error-response "gzip not supported" 500)
          (p/catch
           (p/let [_ (ensure-schema! self)
                   _ (when reset?
                       (storage/set-meta! (.-sql self) snapshot-uploading-meta-key true))
                   _ (when reset?
                       (<set-graph-ready-for-use! self graph-id false))
                   stream (maybe-decompress-stream stream encoding)
                   count (import-snapshot-stream! self stream reset?)
                   _ (when finished?
                       (storage/set-meta! (.-sql self) snapshot-uploading-meta-key false))
                   _ (when finished?
                       (when (seq checksum-param)
                         (storage/set-initial-checksum! (.-sql self) checksum-param)))
                   _ (when finished?
                       (<set-graph-ready-for-use! self graph-id true))]
             (http/json-response :sync/snapshot-upload {:ok true
                                                        :count count}))
           (fn [error]
             (if (sqlite-too-big-error? error)
               (http/error-response "snapshot row too large" 413)
               (throw error)))))))))

(defn handle [{:keys [^js self request url route]}]
  (case (:handler route)
    :sync/user-navigation-init
    (navigation-handler/handle-graph self request)

    :sync/health
    (http/json-response :sync/health {:ok true})

    :sync/pull
    (handle-sync-pull self url)

    :sync/checksum-diagnostics
    (handle-sync-checksum-diagnostics self request)

    :sync/snapshot-stream
    (handle-sync-snapshot-stream self request)

    :sync/snapshot-download
    (handle-sync-snapshot-download self request)

    :sync/admin-reset
    (handle-sync-admin-reset self)

    :sync/tx-batch
    (handle-sync-tx-batch self request)

    :sync/snapshot-upload
    (handle-sync-snapshot-upload self request url)

    (http/not-found)))

(defn- strip-sync-prefix [path]
  (if (string/starts-with? path "/sync/")
    (let [rest-path (subs path (count "/sync/"))
          slash-idx (string/index-of rest-path "/")]
      (if (neg? slash-idx)
        "/"
        (subs rest-path slash-idx)))
    path))

(defn handle-http [^js self request]
  (letfn [(with-cors-error [resp]
            (if (or (p/promise? resp) (instance? js/Promise resp))
              (.catch resp
                      (fn [e]
                        (log/error :db-sync/http-error {:error e})
                        (common/json-response
                         {:error "server error"
                          :debug-message (str e)
                          :debug-stack (when (instance? js/Error e) (.-stack e))}
                         500)))
              resp))]
    (try
      (let [url (js/URL. (.-url request))
            raw-path (.-pathname url)
            path (strip-sync-prefix raw-path)
            method (.-method request)]
        (with-cors-error
          (cond
            (= method "OPTIONS")
            (common/options-response)

            :else
            (if-let [route (or (sync-routes/match-route method path)
                               (semantic-routes/match-internal method path))]
              (if (string/starts-with? path "/semantic/")
                (semantic-handler/handle {:self self :request request :url url :route route})
              (handle {:self self
                       :request request
                       :url url
                       :route route}))
              (http/not-found)))))
      (catch :default e
        (log/error :db-sync/http-error {:error e})
        (common/json-response
         {:error "server error"
          :debug-message (str e)
          :debug-stack (when (instance? js/Error e) (.-stack e))}
         500)))))
