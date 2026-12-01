export const UI_REFRESH = String.raw`
async function refreshOnce(){
  const requestId=++refreshRequestId;
  const [first,who,settings]=await Promise.all([
    call("/api/plans?limit=100&view=cards"),call("/api/whoami"),call("/api/settings")
  ]);
  const collected=[...first.plans];
  let cursor=first.nextCursor, asOf=first.serverNow;
  while(cursor && requestId===refreshRequestId){
    const query=new URLSearchParams({limit:"100",view:"cards",cursor});
    const page=await call("/api/plans?"+query);
    collected.push(...page.plans);
    cursor=page.nextCursor;
    asOf=Math.max(asOf,page.serverNow);
  }
  if(requestId!==refreshRequestId)return;
  zone=normalizeZone(settings.timezone);
  const today=dateLocal(asOf);
  plans=collected;
  activePlans=plans.filter(plan=>plan.status==="RUNNING");
  function syncClocks(now){
    for(const plan of activePlans){
      plan.activeMs+=Math.max(0,now-plan.serverNow);
      plan.serverNow=Math.max(plan.serverNow,now);
    }
    serverNow=now;
    receivedAt=Date.now();
  }
  syncClocks(asOf);
  todayDate=today;
  todayActiveMs=null;
  q("#who").textContent=who.email||"Личный аккаунт";
  q("#tz").value=zone;
  render();
  try{
    const daily=await call("/api/analytics?"+new URLSearchParams({from:today,to:today,timeZone:zone}));
    if(requestId!==refreshRequestId)return;
    syncClocks(daily.serverNow);
    todayActiveMs=daily.totalActiveMs;
    if(q("#today"))q("#today").textContent=duration(todayActiveMs);
    for(const plan of activePlans){
      const clock=q('[data-clock-plan="'+plan.planId+'"]');
      if(clock)clock.textContent=duration(plan.activeMs);
    }
  }catch(error){
    if(requestId!==refreshRequestId)return;
    showToast("Не удалось загрузить время за сегодня. "+error.message,true);
  }
  if(!q("#view-deleted").classList.contains("hidden"))await loadDeleted();
}
let refreshTask=null,refreshAgain=false;
async function refresh(){
  if(refreshTask){refreshAgain=true;return refreshTask;}
  refreshTask=(async()=>{
    do{refreshAgain=false;await refreshOnce();}while(refreshAgain);
  })();
  try{return await refreshTask;}finally{refreshTask=null;}
}
let automaticRefreshTask=null,automaticRefreshPending=false,automaticRefreshTimer=null,navigationRefreshTimer=null,clockTimer=null;
const deferredDetailFields=new WeakSet();
function reportRefreshFailure(error){
  let notice=q("#automaticRefreshNotice");
  if(!notice){
    notice=document.createElement("div");notice.id="automaticRefreshNotice";notice.className="notice error";notice.setAttribute("role","alert");
    q("#notice").after(notice);
  }
  notice.replaceChildren(document.createTextNode("Не удалось обновить данные: "+error.message+". "));
  notice.append(btn("Повторить",()=>automaticRefresh()));
}
async function refreshVisibleDetail(){
  const box=q("#planDetail"),planId=box.dataset.planId,token=detailRequestId;
  if(!planId||q("#view-detail").classList.contains("hidden"))return;
  const next=(await call("/api/plans/"+encodeURIComponent(planId))).plan;
  if(token!==detailRequestId||box.dataset.planId!==planId||q("#view-detail").classList.contains("hidden"))return;
  if(currentDetailPlan&&(next.version!==currentDetailPlan.version||next.deletedAt!==currentDetailPlan.deletedAt)){
    const focused=document.activeElement;
    if(box.contains(focused)&&focused.matches("input,textarea,select")){
      if(!deferredDetailFields.has(focused)){
        deferredDetailFields.add(focused);
        focused.addEventListener("blur",()=>{deferredDetailFields.delete(focused);automaticRefresh();},{once:true});
      }
    }else{
      await openPlan(planId);
    }
  }else{
    const detail={planId,promise:null};
    window.dispatchEvent(new CustomEvent("plan-time-tracker:refresh-visible-detail",{detail}));
    if(detail.promise)await detail.promise;
  }
}
async function automaticRefresh(){
  if(document.hidden)return;
  if(automaticRefreshTask){automaticRefreshPending=true;return automaticRefreshTask;}
  automaticRefreshTask=(async()=>{
    do{
      automaticRefreshPending=false;
      try{await refresh();await refreshVisibleDetail();q("#automaticRefreshNotice")?.remove();}
      catch(error){reportRefreshFailure(error);}
    }while(automaticRefreshPending&&!document.hidden);
  })();
  try{return await automaticRefreshTask;}finally{automaticRefreshTask=null;}
}
function scheduleAutomaticRefresh(){
  clearTimeout(automaticRefreshTimer);
  if(document.hidden)return;
  automaticRefreshTimer=setTimeout(async()=>{await automaticRefresh();scheduleAutomaticRefresh();},30000);
}
function tickClocks(){
  if(document.hidden)return;
  const elapsed=Math.max(0,Date.now()-receivedAt);
  const clocks=new Map(all("[data-clock-plan]").map(node=>[node.dataset.clockPlan,node]));
  for(const plan of activePlans){const clock=clocks.get(plan.planId),value=duration(plan.activeMs+elapsed);if(clock&&clock.textContent!==value)clock.textContent=value;}
  if(todayDate&&dateLocal(serverNow+elapsed)!==todayDate){todayDate=null;automaticRefresh();}
  else if(q("#today")){const value=duration(todayActiveMs==null?null:todayActiveMs+(activePlans.length?elapsed:0));if(q("#today").textContent!==value)q("#today").textContent=value;}
}
function startClock(){clearInterval(clockTimer);clockTimer=setInterval(tickClocks,1000);}
function updateVisibility(){
  clearInterval(clockTimer);clearTimeout(automaticRefreshTimer);
  if(document.hidden)return;
  tickClocks();startClock();automaticRefresh();scheduleAutomaticRefresh();
}
document.addEventListener("visibilitychange",updateVisibility);
window.addEventListener("focus",()=>{if(!document.hidden){automaticRefresh();scheduleAutomaticRefresh();}});
window.addEventListener("plan-time-tracker:view-changed",event=>{
  if(event.detail?.view==="overview"||event.detail?.view==="plans"){
    clearTimeout(navigationRefreshTimer);
    navigationRefreshTimer=setTimeout(automaticRefresh,250);
  }
});
startClock();scheduleAutomaticRefresh();
`;
