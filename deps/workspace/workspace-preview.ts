import { scanMarkdown, visibleHtmlSource } from "./src/features/relay/message-content";
import { plainText } from "./src/features/notifications/content";
type Node = ReturnType<typeof scanMarkdown>["tree"];

function urlLabel(value:string) {
  const url=URL.parse(value);
  if (!url) return "";
  if (["127.0.0.1","localhost","[::1]"].includes(url.hostname)) {
    const name=url.pathname.split("/").pop() ?? "";
    return /^[a-f0-9]{40,}(?:\.|$)/i.test(name) ? "" : name;
  }
  return url.hostname;
}
export function dashboardExcerpt(content:string) {
  // Previously saved excerpts may end in the middle of an image or link destination.
  const intact=content.replace(/!?\[([^\]]*)\]\(\s*<?https?:\/\/[^\s)]*$/i,"$1");
  if(intact.includes("||"))return plainText(intact).replace(/https?:\/\/[^\s<>]+/gi,urlLabel);
  const parsed=scanMarkdown(intact.slice(0,4096));
  if(parsed.tooDeep)return "";
  const attachments:string[]=[];
  function words(node:Node):string {
    if(node.type==="image" || node.type==="imageReference"){
      const label=node.alt || (node.url && urlLabel(node.url));
      if(label)attachments.push(label);
      return "";
    }
    if(node.type==="definition")return "";
    if(node.type==="html")return visibleHtmlSource(node.value || "");
    if(node.value!==undefined)return node.value.replace(/https?:\/\/[^\s<>]+/gi,urlLabel);
    return (node.children||[]).map(words).join(["root","list","listItem","blockquote"].includes(node.type)?" ":"");
  }
  const body=words(parsed.tree).replace(/\s+/g," ").trim() || attachments.join(" · ");
  return Array.from(body).slice(0,200).join("");
}
