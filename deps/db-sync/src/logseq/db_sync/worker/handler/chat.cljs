(ns logseq.db-sync.worker.handler.chat
  "A logged-in user proves ownership of one chat key. Graph membership stays in db-sync."
  (:require ["nostr-tools/pure" :as nostr]
            [goog.crypt :as crypt]
            [logseq.db-sync.common :as common]
            [logseq.db-sync.worker.http :as http]
            [promesa.core :as p]))

(defn- graphs [env]
  (js/JSON.parse (or (aget env "DB_SYNC_CHAT_GRAPHS") "{}")))

(defn- tag [proof name]
  (some #(when (= name (aget % 0)) (aget % 1)) (aget proof "tags")))

(defn- valid-proof? [proof url]
  (try
    (let [ts (aget proof "created_at")]
      (and (= 27235 (aget proof "kind"))
           (= "" (aget proof "content"))
           (js/Number.isSafeInteger ts)
           (<= (js/Math.abs (- (/ (js/Date.now) 1000) ts)) 60)
           (= url (tag proof "u"))
           (= "POST" (tag proof "method"))
           (seq (tag proof "nonce"))
           (nostr/verifyEvent proof)))
    (catch :default _ false)))

(defn- sign [key kind tags]
  (nostr/finalizeEvent #js {:kind kind :tags (clj->js tags) :content ""
                            :created_at (js/Math.floor (/ (js/Date.now) 1000))} key))

(defn- <payload-hash [body]
  (p/let [hash (.digest js/crypto.subtle "SHA-256" (.encode (js/TextEncoder.) body))]
    (crypt/byteArrayToHex (js/Uint8Array. hash))))

(defn- <post [graph key path value]
  (p/let [url (str (aget graph "origin") path)
          body (js/JSON.stringify value)
          hash (<payload-hash body)
          proof (sign key 27235 [["u" url] ["method" "POST"] ["nonce" (js/crypto.randomUUID)]
                                 ["payload" hash]])
          resp (js/fetch url #js {:method "POST" :body body :redirect "error"
                                  :signal (js/AbortSignal.timeout 5000)
                                  :headers #js {"Authorization" (str "Nostr " (js/btoa (js/JSON.stringify proof)))
                                                "Content-Type" "application/json"}})
          result (.json resp)]
    (when (or (not (.-ok resp)) (false? (aget result "accepted")))
      (throw (js/Error. "Chat membership update failed")))
    result))

(defn- <sync-key! [env graph pubkey grant?]
  (p/let [key (js/Uint8Array. (crypt/hexToByteArray (aget env "DB_SYNC_CHAT_STEWARD_KEY")))
          events (<post graph key "/query" #js [#js {:kinds #js [13534] :authors #js [(aget graph "author")] :limit 1}])
          current (first events)]
    (when-not current (throw (js/Error. "Chat membership unavailable")))
    (when (not= grant? (boolean (some #(and (= "member" (aget % 0)) (= pubkey (aget % 1)))
                                      (aget current "tags"))))
      (<post graph key "/events" (sign key (if grant? 9030 9031) [["p" pubkey]])))))

(defn configured? [env graph-id]
  (some? (aget (graphs env) graph-id)))

(defn <relay-access
  "A signed Relay batch may only intersect its own recipients with live graph membership."
  [db env graph-id ^js request]
  (let [graph (aget (graphs env) graph-id)
        auth (.get (.-headers request) "authorization")
        proof (when (and graph auth (.startsWith auth "Nostr "))
                (try (js/JSON.parse (js/atob (.slice auth 6))) (catch :default _ nil)))]
    (if-not (and proof (= (aget graph "author") (aget proof "pubkey"))
                 (valid-proof? proof (.-url request)))
      (http/forbidden)
      (p/let [body (.text request)
              hash (<payload-hash body)
              batch (when (= hash (tag proof "payload"))
                      (try (js/JSON.parse body) (catch :default _ nil)))
              keys (some-> batch (aget "pubkeys"))]
        (if-not (and (array? keys) (string? (aget batch "community"))
                     (= (aget graph "communityId") (aget batch "community")))
          (http/forbidden)
          (p/let [rows (common/<d1-all db {:session "first-primary"}
                                       (str "select i.pubkey from chat_identities i "
                                            "join graph_members m on m.user_id=i.user_id "
                                            "where m.graph_id=? and i.pubkey in (select value from json_each(?))")
                                       graph-id (js/JSON.stringify keys))]
            (http/json-response nil (mapv #(aget % "pubkey") (common/get-sql-rows rows)))))))))

(defn- <member? [db graph-id user-id]
  (p/let [rows (common/<d1-all db {:session "first-primary"}
                               "select 1 from graph_members where graph_id=? and user_id=?" graph-id user-id)]
    (boolean (seq (common/get-sql-rows rows)))))

(declare <grant-member!)

(defn <flush-revocations!
  "Only clear the specific removal we observed. A subsequent invitation supersedes it."
  [db env graph-id & [user-id]]
  (when-let [graph (aget (graphs env) graph-id)]
    (-> (p/let [rows (common/<d1-all db {:session "first-primary"}
                                     (str "select r.id,r.user_id,i.pubkey from chat_revocations r "
                                          "join chat_identities i on i.user_id=r.user_id "
                                          "where r.graph_id=? and (? is null or r.user_id=?)")
                                     graph-id (or user-id nil) (or user-id nil))]
          (p/all
           (mapv (fn [row]
                   (p/let [uid (aget row "user_id")
                           pubkey (aget row "pubkey")
                           rejoined? (<member? db graph-id uid)
                           revoked (when-not rejoined? (<sync-key! env graph pubkey false))
                           ;; A new member may have already entered while the removal was in flight.
                           invited-again? (when revoked (<member? db graph-id uid))
                           _ (when invited-again? (<grant-member! db env graph-id graph uid pubkey))]
                     (common/<d1-run db "delete from chat_revocations where id=?" (aget row "id"))))
                 (common/get-sql-rows rows))))
        (p/then (constantly false))
        (p/catch (constantly true)))))

(defn <flush-pending! [env]
  (p/let [db (aget env "DB")
          rows (common/<d1-all db {:session "first-primary"}
                               "select distinct graph_id from chat_revocations")]
    (p/all (mapv #(<flush-revocations! db env (aget % "graph_id"))
                 (common/get-sql-rows rows)))))

(defn- <grant-member! [db env graph-id graph user-id pubkey]
  (p/let [granted? (-> (<sync-key! env graph pubkey true)
                       (p/then (constantly true))
                       (p/catch (constantly false)))
          current? (<member? db graph-id user-id)]
    (cond
      ;; A concurrent removal may have finished before the grant reached the Relay.
      (not current?)
      (p/let [_ (common/<d1-run db "insert or replace into chat_revocations(graph_id,user_id) values(?,?)"
                                graph-id user-id)
              _ (<flush-revocations! db env graph-id user-id)]
        (http/forbidden))
      granted? (http/json-response nil {:userId user-id})
      :else (http/error-response "Chat service unavailable" 503))))

(defn <bind! [db env user-id ^js request]
  (p/let [proof (p/catch (common/read-json request) (constantly nil))]
    (if-not (and (valid-proof? proof (.-url request)) (= user-id (tag proof "account")))
      (http/forbidden)
      (let [pubkey (aget proof "pubkey")
            graph-id (tag proof "graph")
            graph (when (string? graph-id) (aget (graphs env) graph-id))]
        (if-not graph
          (http/not-found)
          (p/let [_ (common/<d1-run db (str "insert or ignore into chat_identities (user_id,pubkey) "
                                             "select user_id,? from graph_members where graph_id=? and user_id=?")
                                    pubkey graph-id user-id)
                  rows (common/<d1-all db {:session "first-primary"}
                                       (str "select i.pubkey from graph_members m left join chat_identities i on i.user_id=m.user_id "
                                            "where m.graph_id=? and m.user_id=?") graph-id user-id)
                  row (first (common/get-sql-rows rows))]
            (cond
              (nil? row) (http/forbidden)
              (not= pubkey (aget row "pubkey")) (http/error-response "Chat identity already linked" 409)
              :else (p/let [_ (<flush-revocations! db env graph-id)]
                      (<grant-member! db env graph-id graph user-id pubkey)))))))))

(defn <directory [db env user-id graph-id]
  (if-let [graph (aget (graphs env) graph-id)]
    (p/let [result (common/<d1-all db {:session "first-primary"}
                                   (str "select m.user_id, u.username, u.display_name, i.pubkey "
                                        "from graph_members m left join users u on u.id = m.user_id "
                                        "left join chat_identities i on i.user_id = m.user_id "
                                        "where m.graph_id = ? order by m.created_at") graph-id)
            members (mapv (fn [r] {:userId (aget r "user_id") :pubkey (aget r "pubkey")
                                   :username (aget r "username")
                                   :name (or (aget r "display_name") (aget r "username"))})
                          (common/get-sql-rows result))]
      (if (some #(= user-id (:userId %)) members)
        (http/json-response nil {:origin (aget graph "origin")
                                 :communityId (aget graph "communityId")
                                 :author (aget graph "author")
                                 :members members})
        (http/forbidden)))
    (http/not-found)))
