(ns logseq.db-sync.worker.handler.managed-key
  (:require [clojure.string :as string]
            [logseq.db-sync.common :as common]
            [logseq.db-sync.index :as index]
            [logseq.db-sync.worker.handler.e2ee :as e2ee]
            [logseq.db-sync.worker.http :as http]
            [promesa.core :as p]))

(defn- key-bytes [value]
  (when (string? value)
    (try
      (let [binary (js/atob value)]
        (when (= 32 (count binary))
          (js/Uint8Array.from (js/Array.from binary) #(.charCodeAt % 0))))
      (catch :default _ nil))))

(defn configured? [env]
  (some? (key-bytes (some-> env (aget "DB_SYNC_MANAGED_KEY_SECRET")))))

(defn adoption-graph-ids [env]
  (when (configured? env)
    (when-let [value (aget env "DB_SYNC_MANAGED_KEY_ADOPT_GRAPHS")]
      (into #{} (map string/trim) (string/split value #",")))))

(defn- <master-key [env]
  (.importKey (.-subtle js/crypto) "raw"
              (key-bytes (aget env "DB_SYNC_MANAGED_KEY_SECRET"))
              "AES-GCM" false #js ["encrypt" "decrypt"]))

(defn- parameters [graph-id iv]
  #js {:name "AES-GCM" :iv iv
       :additionalData (.encode (js/TextEncoder.) (str "logseq-managed-graph-key:" graph-id))})

(defn- <seal-key [env graph-id payload]
  (p/let [master-key (<master-key env)
          iv (js/crypto.getRandomValues (js/Uint8Array. 12))
          ciphertext (.encrypt (.-subtle js/crypto) (parameters graph-id iv) master-key payload)]
    (common/write-transit [iv (js/Uint8Array. ciphertext)])))

(defn <new-sealed-key [env graph-id]
  (<seal-key env graph-id (js/crypto.getRandomValues (js/Uint8Array. 32))))

(defn- <open-key [env graph-id ciphertext]
  (p/let [master-key (<master-key env)
          [iv payload] (common/read-transit ciphertext)
          key (.decrypt (.-subtle js/crypto) (parameters graph-id iv) master-key payload)]
    (js/btoa (apply str (map #(js/String.fromCharCode %) (array-seq (js/Uint8Array. key)))))))

(defn- <verify-original-key [env url graph-id sample-id key]
  (let [^js graph-store (aget env "LOGSEQ_SYNC_DO")
        store-id (.idFromName graph-store graph-id)
        ^js graph (.get graph-store store-id)
        target (js/URL. (str "/semantic/blocks/" sample-id) url)]
    (.set (.-searchParams target) "graph-id" graph-id)
    (p/let [response (.fetch graph (js/Request. (.toString target)))]
      (when (.-ok response)
        (p/let [block (.json response)]
          (e2ee/<verifies-graph-key? key (aget block "title")))))))

(defn <read-key [db env graph-id user-id]
  (p/let [record (index/<managed-key-record db graph-id user-id)]
    (cond
      (nil? record) (http/forbidden)
      (nil? (:ciphertext record)) (http/not-found)
      (not (configured? env)) (http/error-response "managed graph key unavailable" 503)
      :else
      (-> (p/let [key (<open-key env graph-id (:ciphertext record))
                  response (http/json-response nil {:key key})]
            (.set (.-headers response) "Cache-Control" "no-store")
            response)
          (p/catch (fn [_] (http/error-response "managed graph key unavailable" 503)))))))

(defn <adopt-key [db env url request graph-id user-id]
  (if-not (contains? (adoption-graph-ids env) graph-id)
    (http/forbidden)
    (p/let [{:keys [owner-id encrypted? ready? ciphertext]} (index/<managed-key-record db graph-id)]
      (cond
        (not= owner-id user-id) (http/forbidden)
        ciphertext (http/json-response nil {:ok true})
        (not (and encrypted? ready?)) (http/error-response "graph cannot adopt a managed key" 409)
        :else
        (p/let [body (-> (common/read-json request) (p/catch (constantly nil)))
                key (when body (aget body "key"))
                payload (key-bytes key)
                sample-id (when body (aget body "sample-id"))]
          (if-not (and payload (string? sample-id)
                       (re-matches #"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" sample-id))
            (http/bad-request "invalid managed graph key")
            (p/let [verified? (<verify-original-key env url graph-id sample-id key)]
              (if-not verified?
                (http/error-response "original graph key could not be verified" 409)
                (p/let [sealed (<seal-key env graph-id payload)
                        _ (index/<adopt-managed-key! db graph-id user-id sealed)
                        current (index/<managed-key-record db graph-id user-id)]
                  (if (:ciphertext current)
                    (http/json-response nil {:ok true})
                    (http/error-response "graph cannot adopt a managed key" 409)))))))))))
