import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "./src/shared/design-system/ui/Tooltip";
import { Dialog } from "./src/shared/design-system/ui/Dialog";
import { connection, connectionIssue, issueLabel, type Community } from "./workspace-connection";
import { PeopleDialog, type ReadDirectory, type ContactLabels } from "./workspace-people";

type Props={repo:string;theme:"light"|"dark";readDirectory:ReadDirectory;labels:ContactLabels & {loading:string};trigger:HTMLElement;close():void;opened(id:string):void};
function Contacts({repo,readDirectory,labels,trigger,close,opened}:Props) {
  const [community,setCommunity]=useState<Community>();
  const [error,setError]=useState<ReturnType<typeof connectionIssue>>();
  useEffect(()=>{let live=true;connection(repo).then(c=>{if(live)setCommunity(c);},reason=>{if(live)setError(connectionIssue(reason));});return()=>{live=false;};},[repo]);
  // The loading dialog hands focus to the directory. Explicit dismissal already focuses the toolbar.
  return <TooltipProvider>{community ?
    <PeopleDialog community={community} readDirectory={readDirectory} trigger={{current:trigger}} labels={labels} close={close} opened={opened}/> :
    <Dialog open title={labels.title} size="compact" closeLabel={labels.close} finalFocus={false}
      onOpenChange={o=>{if(!o)close();}}><p className="ls-contact-state" role={error?"alert":"status"}>
        {error==="transfer" ? <button onClick={()=>{close();labels.openTransfer();}}>{labels.transfer}</button>
          : error?issueLabel(error,labels):labels.loading}</p></Dialog>
  }</TooltipProvider>;
}
function mount(element:HTMLElement,_region:string,props:Props) {
  const root=createRoot(element);
  const update=(next:Props)=>{
    element.dataset.colorMode=next.theme;
    root.render(<Contacts key={next.repo} {...next}/>);
  };
  update(props);return {update,dispose:()=>root.unmount()};
}
Object.assign(globalThis,{LogseqBuzzContacts:{mount}});
