import { STEP_STATUSES } from '../shared/index.js';

export const UI_TRACKER = String.raw`(()=> {
  const root=document.querySelector("#planDetail");
  if(!root)return;
  const make=(tag,text,cls)=>{const element=document.createElement(tag);if(text!==undefined&&text!==null)element.textContent=text;if(cls)element.className=cls;return element;};
  const duration=(value)=>{if(value==null)return "—";let minutes=Math.max(0,Math.round(value/60000));const days=Math.floor(minutes/1440),hours=Math.floor(minutes%1440/60),rest=minutes%60;return days?days+" д "+hours+" ч "+rest+" мин":hours?hours+" ч "+rest+" мин":rest+" мин";};
  const date=(value)=>value==null?"—":new Intl.DateTimeFormat("ru-RU",{dateStyle:"medium",timeStyle:"short",timeZone:document.querySelector("#tz")?.value||Intl.DateTimeFormat().resolvedOptions().timeZone}).format(new Date(value));
  const statusNames={PENDING:"Ожидает",RUNNING:"Выполняется",BLOCKED:"Заблокирован",DONE:"Завершён",OPEN:"Активная попытка",CLOSED:"Закрыта",ABANDONED:"Прервана",PASSED:"Пройдена",NOT_RUN:"Не запускалась"};
  const uuid=()=>crypto.randomUUID();
  async function api(path,options){const response=await fetch(path,{...options,headers:{"content-type":"application/json",...(options&&options.headers||{})},cache:"no-store"});const data=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(data.error&&data.error.message||"HTTP "+response.status);error.status=response.status;error.code=data.error&&data.error.code;error.details=data.error&&data.error.details;throw error;}return data;}
  const pendingCommands=new Map(),rejectedCommands=new Set(),terminalRejectedCommands=new Set(),rejectedVersions=new Map(),retryVersions=new Map();
  const terminalDomainRejections=new Set(["RESULT_REVISION_STALE","LEASE_EXPIRED","STEP_NOT_STARTED","STEP_ALREADY_EXISTS","REWORK_REQUIRED","ATTEMPT_CLOSED","LEASE_FENCED","ACTIVE_ATTEMPT_EXISTS"]);
  async function hasMatchingFinalDomainRejection(envelope,error){if(error.status!==409||!terminalDomainRejections.has(error.code))return false;try{const receipt=await api("/api/tracker/commands/"+encodeURIComponent(envelope.commandId));return receipt.status==="FINAL"&&receipt.commandId===envelope.commandId&&receipt.commandType===envelope.commandType&&receipt.error?.code===error.code&&!receipt.result;}catch{return false;}}
  async function readCurrentVersion(payload){const stepId=payload.stepId;if(stepId){const planId=payload.planId||root.dataset.planId;if(!planId)return null;const snapshot=await api("/api/tracker/plans/"+encodeURIComponent(planId)+"/execution");const step=(snapshot.steps||[]).find(item=>item.step_id===stepId);return step&&Number.isSafeInteger(step.version)?step.version:null;}const planId=payload.planId;if(!planId)return null;const snapshot=await api("/api/plans/"+encodeURIComponent(planId)+"");return Number.isSafeInteger(snapshot.plan&&snapshot.plan.version)?snapshot.plan.version:null;}
  async function command(type,payload,expectedVersion){const key=type+":"+(payload.stepId||payload.planId||payload.attemptId||"new"),scope=payload.stepId||payload.planId||null,retryVersion=expectedVersion!==undefined?retryVersions.get(key):undefined,effectiveVersion=Number.isSafeInteger(retryVersion)?Math.max(expectedVersion,retryVersion):expectedVersion,identity={payload,expectedVersion:effectiveVersion};let envelope=pendingCommands.get(key);if(envelope&&!rejectedCommands.has(key)&&!rejectedVersions.has(key)&&!terminalRejectedCommands.has(key)&&JSON.stringify(envelope.payload)===JSON.stringify(payload))identity.expectedVersion=envelope.expectedVersion;if(envelope&&terminalRejectedCommands.has(key)){envelope=null;pendingCommands.delete(key);terminalRejectedCommands.delete(key)}if(envelope&&rejectedCommands.has(key)&&JSON.stringify({payload:envelope.payload,expectedVersion:envelope.expectedVersion})!==JSON.stringify(identity)){envelope=null;pendingCommands.delete(key);rejectedCommands.delete(key)}if(envelope&&rejectedVersions.has(key)){envelope=null;pendingCommands.delete(key);rejectedVersions.delete(key)}if(envelope&&!rejectedCommands.has(key)&&JSON.stringify({payload:envelope.payload,expectedVersion:envelope.expectedVersion})!==JSON.stringify(identity)){const error=new Error("Исход предыдущей команды неизвестен. Сначала повторите её без изменения данных.");error.code="COMMAND_OUTCOME_UNKNOWN";throw error}if(!envelope){envelope={schemaVersion:1,commandId:uuid(),commandType:type,payload};if(identity.expectedVersion!==undefined)envelope.expectedVersion=identity.expectedVersion;pendingCommands.set(key,envelope)}try{const response=await api("/api/commands",{method:"POST",body:JSON.stringify(envelope)});if(response?.commandId!==envelope.commandId||response.outcome!=="OK"||typeof response.applied!=="boolean"||typeof response.replayed!=="boolean"||response.applied===response.replayed||!response.result||typeof response.result!=="object"||Array.isArray(response.result)||response.error){const error=new Error("Ответ команды не подтверждает её результат. Повторите запрос без изменения данных.");error.code="COMMAND_OUTCOME_UNKNOWN";throw error}pendingCommands.delete(key);rejectedCommands.delete(key);terminalRejectedCommands.delete(key);rejectedVersions.delete(key);retryVersions.delete(key);return response.result}catch(error){if(type==="RecordAssessment"&&error.status>=400&&error.status<500&&error.code){pendingCommands.delete(key);throw error}if(error.code==="VALIDATION_ERROR")rejectedCommands.add(key);else if(await hasMatchingFinalDomainRejection(envelope,error))terminalRejectedCommands.add(key);if(error.code==="VERSION_CONFLICT"&&scope){try{const currentVersion=await readCurrentVersion(payload);if(Number.isSafeInteger(currentVersion)){rejectedVersions.set(key,currentVersion);retryVersions.set(key,currentVersion);}}catch{}}throw error;}}
  function refreshAcceptedPlan(planId,successMessage){return new Promise((resolve,reject)=>window.dispatchEvent(new CustomEvent("plan-time-tracker:refresh-plan",{detail:{planId,successMessage,resolve,reject}})));}
  function inputField(labelText,options){const wrap=make("div",null,"field"),label=make("label",labelText),control=make(options&&options.tag||"input");control.type=options&&options.type||"text";if(options&&options.maxLength)control.maxLength=options.maxLength;if(options&&options.required)control.required=true;if(options&&options.placeholder)control.placeholder=options.placeholder;if(options&&options.value!==undefined)control.value=options.value;if(options&&options.rows)control.rows=options.rows;control.dataset.draftField=options&&options.key||labelText;const id="tracker-"+uuid();control.id=id;label.htmlFor=id;wrap.append(label,control);return {wrap,control};}
  function selectField(labelText,values,selected){
    const wrap=make("div",null,"field"),label=make("label",labelText),control=make("select"),id="tracker-"+uuid();
    control.dataset.draftField=labelText;
    control.id=id;
    control.required=true;
    label.htmlFor=id;
    for(const value of values){
      const option=make("option",statusNames[value]);
      option.value=value;
      control.append(option);
    }
    control.value=selected;
    wrap.append(label,control);
    return {wrap,control};
  }
  const viewState=new Map();
  function stateFor(planId){if(!viewState.has(planId))viewState.set(planId,{drafts:new Map(),cards:new Map(),details:new Map(),errors:new Map(),sequence:0});return viewState.get(planId);}
  function fieldKey(control){return control.dataset.draftField||control.getAttribute("aria-label")||control.name;}
  function captureDrafts(container){const planId=container.dataset.planId||root.dataset.planId;if(!planId)return;const state=stateFor(planId);for(const form of container.querySelectorAll("[data-tracker-form]")){const values={};for(const control of form.querySelectorAll("input,textarea,select")){const key=fieldKey(control);if(key&&control.dataset.draftDirty==="true")values[key]={value:control.value,checked:control.checked,sequence:Number(control.dataset.draftSequence)||0};}if(Object.keys(values).length)state.drafts.set(form.dataset.trackerForm,values);else state.drafts.delete(form.dataset.trackerForm);}for(const disclosure of container.querySelectorAll("details[data-tracker-disclosure]"))state.details.set(disclosure.dataset.trackerDisclosure,disclosure.open);}
  function restoreDrafts(container){const planId=container.dataset.planId||root.dataset.planId;if(!planId||planId!==root.dataset.planId)return;const state=stateFor(planId);for(const form of container.querySelectorAll("[data-tracker-form]")){const values=state.drafts.get(form.dataset.trackerForm);if(!values)continue;for(const control of form.querySelectorAll("input,textarea,select")){const saved=values[fieldKey(control)];if(!saved)continue;control.dataset.draftDirty="true";control.dataset.draftSequence=String(saved.sequence||0);control.value=saved.value;if(control.type==="checkbox"||control.type==="radio")control.checked=saved.checked;control.dispatchEvent(new Event("change",{bubbles:false}));}}for(const disclosure of container.querySelectorAll("details[data-tracker-disclosure]")){if(state.details.has(disclosure.dataset.trackerDisclosure))disclosure.open=state.details.get(disclosure.dataset.trackerDisclosure);}}
  function draftForm(form,key){form.dataset.trackerForm=key;return form;}
  function snapshotDraft(form,planId){const fields={};for(const control of form.querySelectorAll("input,textarea,select")){const key=fieldKey(control);if(key)fields[key]={value:control.value,checked:control.checked,sequence:Number(control.dataset.draftSequence)||0};}return {planId,formKey:form.dataset.trackerForm,fields};}
  function sameDraftField(value,submitted){return value&&submitted&&value.sequence===submitted.sequence&&value.value===submitted.value&&value.checked===submitted.checked;}
  function clearDraft(submission){if(!submission?.planId||!submission.formKey)return;const state=stateFor(submission.planId),values=state.drafts.get(submission.formKey);if(values){for(const [key,submitted] of Object.entries(submission.fields))if(sameDraftField(values[key],submitted))delete values[key];if(!Object.keys(values).length)state.drafts.delete(submission.formKey);}if(root.dataset.planId!==submission.planId)return;for(const form of root.querySelectorAll("[data-tracker-form]")){if(form.dataset.trackerForm!==submission.formKey)continue;for(const control of form.querySelectorAll("input,textarea,select")){const value={value:control.value,checked:control.checked,sequence:Number(control.dataset.draftSequence)||0};if(sameDraftField(value,submission.fields[fieldKey(control)])){delete control.dataset.draftDirty;delete control.dataset.draftSequence;}}}}
  function markDraft(event){if(event.target.matches("input,textarea,select")&&event.target.closest("[data-tracker-form]")){event.target.dataset.draftDirty="true";event.target.dataset.draftSequence=String(++stateFor(root.dataset.planId).sequence);captureDrafts(root);}}root.addEventListener("input",markDraft);root.addEventListener("change",markDraft);
  window.addEventListener("plan-time-tracker:plan-will-render",()=>captureDrafts(root));
  window.addEventListener("plan-time-tracker:draft-submitted",event=>{const detail=event.detail||{};if(detail.form&&detail.planId)detail.submission=snapshotDraft(detail.form,detail.planId);});
  window.addEventListener("plan-time-tracker:draft-cleared",event=>clearDraft(event.detail?.submission));
  function setMessage(target,text,error){target.textContent=text||"";target.classList.toggle("error",Boolean(error));}
  function status(value){return statusNames[value]||value||"Неизвестно";}
  function sectionFor(id){const section=make("section",null,"tracker-section");section.dataset.trackerPanel="true";section.dataset.planId=id;section.setAttribute("aria-labelledby","tracker-heading");return section;}
  let renderToken=0,loadingPlanId=null,pendingSuccessFeedback="",pendingSuccessPlanId=null;
  let snapshotSignature=null,snapshotPlanId=null,backgroundSnapshotToken=0;
  const deferredSnapshotFields=new WeakSet();
  function signature(snapshot){return JSON.stringify(snapshot,(key,value)=>["serverNow","activeMs","calendarMs","pausedMs"].includes(key)?undefined:value);}
  async function refreshVisibleSnapshot(planId){
    const token=++backgroundSnapshotToken,renderAtStart=renderToken;
    const snapshot=await api("/api/tracker/plans/"+encodeURIComponent(planId)+"/execution");
    if(token!==backgroundSnapshotToken||renderAtStart!==renderToken||root.dataset.planId!==planId||document.querySelector("#view-detail").classList.contains("hidden"))return;
    if(snapshotPlanId===planId&&snapshotSignature===signature(snapshot))return;
    const focused=document.activeElement;
    if(root.contains(focused)&&focused.matches("input,textarea,select")){
      if(!deferredSnapshotFields.has(focused)){
        deferredSnapshotFields.add(focused);
        focused.addEventListener("blur",()=>{deferredSnapshotFields.delete(focused);refreshVisibleSnapshot(planId).catch(()=>{});},{once:true});
      }
      return;
    }
    await renderTracker(true,snapshot);
    window.dispatchEvent(new Event("plan-time-tracker:forecast-refresh"));
  }
  window.addEventListener("plan-time-tracker:refresh-visible-detail",event=>{
    const detail=event.detail;if(detail?.planId===root.dataset.planId)detail.promise=refreshVisibleSnapshot(detail.planId);
  });
  async function renderTracker(force,providedSnapshot){const planId=root.dataset.planId;if(!planId)return;if(pendingSuccessPlanId!==planId){pendingSuccessFeedback="";pendingSuccessPlanId=planId;}const current=root.querySelector("[data-tracker-panel]");if(!force&&current&&current.dataset.planId===planId)return;if(!force&&loadingPlanId===planId)return;const token=++renderToken;loadingPlanId=planId;if(current){captureDrafts(current);const prior=current.querySelector('[role="status"][aria-live="polite"]');if(current.dataset.planId===planId&&prior&&prior.textContent.trim()&&prior.textContent!=="Загружаю этапы…"&&!prior.classList.contains("error"))pendingSuccessFeedback=prior.textContent;current.remove();}const panel=sectionFor(planId),heading=make("h3","Этапы плана"),refresh=make("button","Обновить этапы");refresh.type="button";refresh.addEventListener("click",()=>{renderTracker(true);window.dispatchEvent(new Event("plan-time-tracker:forecast-refresh"))});heading.id="tracker-heading";panel.append(heading,refresh);const message=make("p","Загружаю этапы…","muted");message.setAttribute("role","status");message.setAttribute("aria-live","polite");panel.append(message);if(root.querySelector(".plan-metadata"))root.insertBefore(panel,root.querySelector(".plan-metadata"));else root.append(panel);
    try{const snapshot=providedSnapshot||await api("/api/tracker/plans/"+encodeURIComponent(planId)+"/execution");if(token!==renderToken||root.dataset.planId!==planId)return;snapshotSignature=signature(snapshot);snapshotPlanId=planId;panel.replaceChildren(heading,refresh);panel.append(message);setMessage(message,snapshot.plan.deletedAt!=null?"План удалён. Этапы доступны только для чтения.":"");if(pendingSuccessFeedback){setMessage(message,pendingSuccessFeedback);pendingSuccessFeedback="";}window.dispatchEvent(new CustomEvent("plan-time-tracker:completion-updated",{detail:snapshot.plan}));const documentPlan=typeof snapshot.plan.planText==="string";panel.classList.add("document-plan");heading.textContent="Этапы";const steps=snapshot.steps||[];const incompletes=steps.filter((step)=>!step.readyToFinish);      const stepList=make("div",null,"tracker-list");panel.append(stepList);
      renderDeck(stepList,steps,snapshot.plan,planId,message,()=>renderTracker(true),heading,refresh);
      if(documentPlan){const source=make("details",null,"plan-source"),sourceTitle=make("summary","Исходный текст"),text=make("textarea");text.readOnly=true;text.value=snapshot.plan.planText;text.setAttribute("aria-label","Исходный текст плана");text.rows=12;source.append(sourceTitle,text);panel.append(source);}restoreDrafts(panel);
      if(snapshot.plan.deletedAt==null&&incompletes.length&&["RUNNING","PAUSED"].includes(snapshot.plan.status)){const finishForm=make("form",null,"tracker-form"),finishReason=inputField("Почему завершаем с незавершёнными этапами",{tag:"textarea",required:true,maxLength:1000,rows:2}),finish=make("button","Завершить досрочно","danger");finish.type="submit";draftForm(finishForm,"finish-exception");finishForm.append(make("p","Осталось завершить этапов — "+incompletes.length),finishReason.wrap,finish);finishForm.addEventListener("submit",async(event)=>{event.preventDefault();if(!window.confirm("Завершить план с зафиксированным исключением? Таймер будет остановлен."))return;let accepted=false;const submittedDraft=snapshotDraft(finishForm,planId);finish.disabled=true;try{await command("FinishPlan",{planId:planId,allowIncomplete:true,reason:finishReason.control.value},snapshot.plan.version);accepted=true;clearDraft(submittedDraft);setMessage(message,"План завершён с сохранённым исключением.");await renderTracker(true);try{await refreshAcceptedPlan(planId,"План завершён с сохранённым исключением.");}catch{if(root.dataset.planId===planId)setMessage(root.querySelector("[data-tracker-panel] [role=status]")||message,"План завершён, но данные не обновились. Перезагрузите страницу.",true);}}catch(error){setMessage(message,(error.code||"ERROR")+": "+error.message,true);}finally{finish.disabled=accepted;}});const exception=make("details",null,"finish-exception");exception.dataset.trackerDisclosure="finish-exception";exception.append(make("summary","Завершить с незавершёнными этапами"),finishForm);panel.append(exception);restoreDrafts(exception.parentElement);}
    }catch(error){if(token===renderToken)setMessage(message,(error.code||"ERROR")+": "+error.message,true);}finally{if(token===renderToken)loadingPlanId=null;}}
  // Render Markdown with DOM nodes: raw HTML and executable URLs stay text.
  function inlineMarkdown(target,text){
    const pattern=/(\x60+)([^\x60]+)\1|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^\s)]+)\)/g;let cursor=0;
    for(const match of text.matchAll(pattern)){
      target.append(document.createTextNode(text.slice(cursor,match.index)));
      if(match[1])target.append(make("code",match[2]));
      else if(match[3])target.append(make("strong",match[3]));
      else {let url;try{url=new URL(match[5],location.href);}catch{}if(url&&["http:","https:"].includes(url.protocol)){const link=make("a",match[4]);link.href=url.href;target.append(link);}else target.append(document.createTextNode(match[0]));}
      cursor=match.index+match[0].length;
    }
    target.append(document.createTextNode(text.slice(cursor)));
  }
  function markdown(text){
    const container=make("div",null,"plan-prose"),lines=text.replace(/\r\n/g,"\n").split("\n");let paragraph=[],listStack=[],fence=null,codeLines=[];
    const flush=()=>{if(paragraph.length){const p=make("p");inlineMarkdown(p,paragraph.join("\n"));container.append(p);paragraph=[];}};
    const endLists=()=>{listStack=[];};
    const cells=line=>line.trim().replace(/^\||\|$/g,"").split(/(?<!\\)\|/).map(x=>x.trim().replace(/\\\|/g,"|"));
    for(let i=0;i<lines.length;i++){
      const line=lines[i],code=line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
      if(fence){if(code&&code[1][0]===fence[0]&&code[1].length>=fence.length&&!code[2].trim()){const pre=make("pre");pre.append(make("code",codeLines.join("\n")));container.append(pre);fence=null;codeLines=[];}else codeLines.push(line);continue;}
      if(code){flush();endLists();fence=code[1];continue;}
      if(!line.trim()){flush();endLists();continue;}
      const heading=line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
      if(heading){flush();endLists();const h=make("h"+Math.min(4,heading[1].length+1));inlineMarkdown(h,heading[2]);container.append(h);continue;}
      if(i+1<lines.length&&line.includes("|")&&/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i+1])){
        flush();endLists();const wrap=make("div",null,"plan-table-scroll"),table=make("table"),head=make("thead"),row=make("tr"),body=make("tbody");wrap.tabIndex=0;wrap.setAttribute("role","region");wrap.setAttribute("aria-label","Таблица плана");for(const text of cells(line)){const th=make("th");th.scope="col";inlineMarkdown(th,text);row.append(th);}head.append(row);i+=2;for(;i<lines.length&&lines[i].trim()&&lines[i].includes("|");i++){const tr=make("tr");for(const text of cells(lines[i])){const td=make("td");inlineMarkdown(td,text);tr.append(td);}body.append(tr);}i--;table.append(head,body);wrap.append(table);container.append(wrap);continue;
      }
      const item=line.match(/^(\s*)([-+*]|\d+[.)])\s+(.+)$/);
      if(item){flush();const depth=item[1].length,tag=/\d/.test(item[2])?"ol":"ul";while(listStack.length&&(listStack.at(-1).depth>depth||listStack.at(-1).depth===depth&&listStack.at(-1).tag!==tag))listStack.pop();if(!listStack.length||listStack.at(-1).depth<depth){const list=make(tag);if(tag==="ol")list.start=parseInt(item[2],10);const parent=listStack.at(-1)?.last||container;parent.append(list);listStack.push({depth,tag,list,last:null});}const li=make("li");inlineMarkdown(li,item[3]);listStack.at(-1).list.append(li);listStack.at(-1).last=li;continue;}
      if(/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)){flush();endLists();container.append(make("hr"));continue;}
      if(listStack.length&&/^\s{2,}\S/.test(line)){inlineMarkdown(listStack.at(-1).last,"\n"+line.trim());continue;}
      endLists();paragraph.push(line);
    }
    flush();if(fence){const pre=make("pre");pre.append(make("code",codeLines.join("\n")));container.append(pre);}return container;
  }
  function renderDocumentStep(step,plan,planId,message,reload){
    const card=make("article",null,"tracker-card document-step"),heading=make("h3"),toggle=make("button",null,"tracker-card-toggle"),title=make("strong",step.title),statusLabel=make("span",statusNames[step.status],"tracker-card-status"),indicator=make("span"),body=make("div",null,"tracker-card-body");
    card.dataset.stepId=step.step_id;
    body.id="tracker-card-"+step.step_id;
    toggle.type="button";
    toggle.dataset.checkpointToggle=step.step_id;
    toggle.setAttribute("aria-controls",body.id);
    indicator.setAttribute("aria-hidden","true");
    toggle.append(title,indicator);
    heading.append(toggle);
    const header=make("div",null,"step-header");
    header.append(heading,statusLabel);
    card.append(header,body);
    const state=stateFor(planId),setExpanded=expanded=>{state.cards.set(step.step_id,expanded);toggle.setAttribute("aria-expanded",String(expanded));body.hidden=!expanded;indicator.textContent=expanded?"▾":"▸";};toggle.setExpanded=setExpanded;setExpanded(state.cards.get(step.step_id)??true);toggle.addEventListener("click",()=>setExpanded(toggle.getAttribute("aria-expanded")!=="true"));
    card.dataset.status=step.status;
    const tools=make("div",null,"step-tools");
    const features=make("button","Признаки","features-open");
    features.type="button";
    features.addEventListener("click",()=>window.dispatchEvent(new CustomEvent("plan-time-tracker:features",{
      detail:{planId,step,planned:plan.status==="PLANNED",deleted:plan.deletedAt!=null,command,refreshAcceptedPlan}
    })));
    header.append(features);
    if(plan.deletedAt==null&&plan.status==="RUNNING"){
      const form=draftForm(make("form",null,"tracker-form step-status-form"),"status:"+step.step_id);
      const field=selectField("Статус этапа",${JSON.stringify(STEP_STATUSES)},step.status);
      const save=make("button","Сохранить статус"),errorText=make("p",null,"form-error");
      const statusTitle=field.wrap.querySelector("label");
      const draftHint=make("span","Не сохранено","draft-hint");
      draftHint.setAttribute("role","status");
      draftHint.hidden=true;
      field.control.addEventListener("change",()=>{draftHint.hidden=field.control.value===step.status;});
      const caption=make("div",null,"status-caption");
      caption.append(statusTitle,draftHint);
      field.wrap.prepend(caption);
      save.type="submit";
      errorText.setAttribute("role","alert");
      form.append(field.wrap,save,errorText);
      form.addEventListener("submit",async event=>{
        event.preventDefault();
        const submission=snapshotDraft(form,planId);
        save.disabled=true;
        try{
          await command("SetStepStatus",{stepId:step.step_id,status:field.control.value},step.version);
          clearDraft(submission);
          pendingSuccessFeedback="Статус этапа сохранён.";
          pendingSuccessPlanId=planId;
          await reload();
          window.dispatchEvent(new Event("plan-time-tracker:forecast-refresh"));
        }catch(error){
          setMessage(errorText,(error.code||"ERROR")+": "+error.message,true);
        }finally{
          save.disabled=false;
        }
      });
      tools.append(form);
    }
    // Skip the original stage heading because the disclosure already carries it.
    body.append(markdown(typeof plan.planText==="string"?step.content.replace(/^.*(?:\r?\n|$)/,""):step.content));
    body.append(make("div",null,"step-forecast"));
    if(tools.childElementCount)body.append(tools);
    return card;
  }
  function renderDeck(list,steps,plan,planId,message,reload,heading,refresh){
    const preamble = typeof plan.planText === "string"
      ? plan.planText.slice(0,steps.length ? plan.planText.indexOf(steps[0].content) : undefined).trim()
      : [plan.description,plan.acceptanceCriteria].filter(Boolean).join("\n\n");
    if (!steps.length && !preamble) {
      list.append(make("p","В этом плане пока нет этапов.","muted"));
      return;
    }
    const state=stateFor(planId);
    const first = preamble ? -1 : 0;
    const last = steps.length-1;
    let index = steps.findIndex(step=>step.step_id===state.selected);
    if (index<0 && (state.selected!=="context" || !preamble)) {
      index=steps.findIndex(step=>step.status==="RUNNING");
      if(index<0)index=Math.max(0,steps.findIndex(step=>step.status!=="DONE"));
      if(!steps.length)index=-1;
    }
    const controls=make("div",null,"deck-controls");
    const arrow=(label,delta)=>{
      const el=make("button",delta<0?"‹":"›","deck-arrow");
      el.type="button";
      el.setAttribute("aria-label",label);
      el.addEventListener("click",()=>show(index+delta));
      return el;
    };
    const previous=arrow("Предыдущая карточка",-1),next=arrow("Следующая карточка",1);
    const context=make("button","Контекст","context-switch");
    context.type="button";
    context.addEventListener("click",()=>show(index<0?state.lastIndex??0:-1));
    heading.setAttribute("aria-live","polite");
    refresh.title="Обновить этапы";
    refresh.setAttribute("aria-label",refresh.title);
    refresh.textContent="↻";
    controls.append(previous,heading,next);
    if(preamble && steps.length)controls.append(context);
    controls.append(refresh);
    list.setAttribute("role","region");
    list.setAttribute("aria-roledescription","Карусель");
    list.setAttribute("aria-label","Карточки плана");
    const viewport=make("div",null,"deck-viewport");
    viewport.tabIndex=0;
    list.append(controls,viewport);
    function show(to){
      if(to<first || to>last)return;
      captureDrafts(list);
      const direction=Math.sign(to-index);
      index=to;
      const step=steps[index];
      state.selected=step?.step_id??"context";
      if(step)state.lastIndex=index;
      const position=make("span",step?"Этап "+(index+1)+" из "+steps.length:"Контекст");
      const short=make("span",step?(index+1)+" / "+steps.length:"Контекст","short-position");
      short.setAttribute("aria-hidden","true");
      heading.replaceChildren(position,short);
      heading.setAttribute("aria-label",position.textContent);
      context.textContent=step?"Контекст":"К этапу";
      previous.disabled=index===first;
      next.disabled=index===last;
      const card=step?renderDocumentStep(step,plan,planId,message,reload):make("article",null,"tracker-card context-card");
      if(!step)card.append(markdown(preamble));
      viewport.replaceChildren(card);
      restoreDrafts(list);
      // A swipe can start several screens down in a long description.
      if(direction && controls.getBoundingClientRect().top<0)controls.scrollIntoView({block:"start"});
      if(direction && !matchMedia("(prefers-reduced-motion: reduce)").matches){
        card.animate([{transform:"translateX("+(direction*32)+"%)",opacity:0},{transform:"translateX(0)",opacity:1}],
          {duration:280,easing:"cubic-bezier(.16,.76,.25,1)"});
      }
      window.dispatchEvent(new CustomEvent("plan-time-tracker:card",{detail:{planId}}));
    }
    list.onkeydown=event=>{
      if(event.target.closest("input,textarea,select,pre,.plan-table-scroll")||event.altKey||event.ctrlKey||event.metaKey)return;
      const target={ArrowRight:index+1,ArrowLeft:index-1,Home:first,End:last}[event.key];
      if(!Number.isInteger(target))return;
      event.preventDefault();
      show(target);
      if(!list.contains(document.activeElement))viewport.focus({preventScroll:true});
    };
    const swipeDistancePx=48;
    let origin;
    viewport.addEventListener("touchstart",event=>{
      origin=event.touches.length===1 && !event.target.closest("input,select,textarea,button,a,pre,.plan-table-scroll")
        ?event.touches[0]:null;
    },{passive:true});
    viewport.addEventListener("touchcancel",()=>{origin=null;});
    viewport.addEventListener("touchend",event=>{
      if(!origin)return;
      const touch=event.changedTouches[0], dx=touch.clientX-origin.clientX, dy=touch.clientY-origin.clientY;
      origin=null;
      if(Math.abs(dx)>=swipeDistancePx && Math.abs(dx)>Math.abs(dy)*1.5)show(index-Math.sign(dx));
    },{passive:true});
    show(index);
  }

  document.addEventListener("keydown",event=>{
    if(event.defaultPrevented||!["ArrowLeft","ArrowRight"].includes(event.key))return;
    if(document.querySelector("dialog[open],#modal:not(.hidden)")||!root.getClientRects().length)return;
    if(event.target.closest("form,[contenteditable=true],.tracker-list"))return;
    root.querySelector(".tracker-list")?.onkeydown?.(event);
  });

  window.addEventListener("plan-time-tracker:plan-rendered",event=>{if(event.detail?.planId===root.dataset.planId)restoreDrafts(root);if(event.detail?.planId===root.dataset.planId&&event.detail.successMessage){pendingSuccessPlanId=event.detail.planId;pendingSuccessFeedback=event.detail.successMessage;}});
  const observer=new MutationObserver(()=>{renderTracker(false).catch(()=>{});});observer.observe(root,{childList:true});
})();`;
