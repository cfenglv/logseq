import {connection, type Community} from "./workspace-connection";

type Activity = {kind:string; id:string; channel:string; thread?:string};
type ActivityCard = {items:Activity[]; missingSources:string[]; followedOnly?:boolean};

function followedCard(card:ActivityCard, room?:Community):ActivityCard {
  const missingSources=new Set(card.missingSources);
  if (!room) missingSources.add("channel");
  const items=card.items.filter(row=>row.kind!=="channel" ||
    (room && room.session.unread.following(row.channel,row.thread || row.id))).slice(0,7);
  return {items,missingSources:[...missingSources]};
}

async function followSession(repo:string) {
  try {
    const room=await connection(repo);
    await room.session.unread.ensure();
    return room;
  } catch {
    return undefined;
  }
}

export async function finishDashboard(repo:string, board:{cards:Record<string,ActivityCard>; recent:Activity[]; recentUnavailable:boolean}) {
  const filtered=Object.entries(board.cards).filter(([,card])=>card.followedOnly);
  if (!filtered.length) return board;
  const room=await followSession(repo);
  for (const [id,card] of filtered) board.cards[id]=followedCard(card,room);
  if (board.cards.recent) {
    board.recent=board.cards.recent.items;
    board.recentUnavailable=board.cards.recent.missingSources.length>0;
  }
  return board;
}

export async function finishCliCard(repo:string, result:ActivityCard & {state:string}) {
  if (!result.followedOnly) return result;
  const {items,missingSources}=followedCard(result,await followSession(repo));
  const state=missingSources.length ? (items.length ? "partial" : "unavailable") : (items.length ? "ready" : "empty");
  const {followedOnly,...rest}=result;
  return {...rest,items,missingSources,state};
}
