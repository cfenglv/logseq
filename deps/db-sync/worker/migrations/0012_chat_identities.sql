create table if not exists chat_identities (user_id TEXT primary key not null, pubkey TEXT not null unique);
create table if not exists chat_revocations (
  id integer primary key autoincrement,
  graph_id text not null,
  user_id text not null,
  unique (graph_id, user_id)
);
