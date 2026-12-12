import { AGENT_TASK_SCHEMA } from '../atlm/model.js';

// This script shares labels, formatting and the API client with the forecast view.
export const featureEditor = String.raw`
  const taskSchema=${JSON.stringify(AGENT_TASK_SCHEMA)};
  const subfields={
    id:"Идентификатор", key:"Ключ", name:"Название", kind:"Тип", change:"Изменение",
    description:"Описание", evidence:"Обоснование", contractControl:"Владелец контракта",
    role:"Роль", operations:"Операции", action:"Действие", work:"Объём работ",
    contractState:"Контракт", retryPolicy:"Повторы", idempotency:"Идемпотентность",
    recovery:"Восстановление", authType:"Авторизация", accessState:"Доступ",
    verificationScenarioIds:"Идентификаторы сценариев",reason:"Причина",checkedSource:"Проверенный источник"
  };
  const optionNames={
    CREATE:"Создать",MODIFY:"Изменить",REMOVE:"Удалить",ADD:"Добавить",USE:"Использовать",
    COMPATIBLE:"Совместимое изменение",BREAKING:"Нарушает совместимость",DEBUG:"Диагностика",
    REFACTOR:"Рефакторинг",MIGRATE:"Миграция",VERIFY:"Проверка",ANALYZE:"Анализ",OPERATE:"Эксплуатация",
    OWNED:"Свой",FOREIGN:"Внешний",SERVICE:"Сервис",DATASTORE:"Хранилище",QUEUE:"Очередь",
    PLATFORM:"Платформа",EVENT:"Событие",STORAGE:"Хранилище",CONFIG:"Настройки",UI:"Интерфейс",
    READ:"Чтение",WRITE:"Запись",KNOWN:"Известен",PARTIAL:"Частично известен",UNKNOWN:"Неизвестно",
    NOT_REQUIRED:"Не требуется",NOT_APPLICABLE:"Не применяется",EXISTING:"Уже есть",IMPLEMENT:"Реализовать",
    NONE:"Без авторизации",API_KEY:"Ключ API",SERVICE_ACCOUNT:"Сервисная учётная запись",
    AVAILABLE:"Есть",MISSING:"Нет",OTHER:"Другое",TOOLING:"Инструменты",RUNTIME:"Среда выполнения",DATA_MODEL:"Модель данных"
  };
  function initialValue(schema){
    if(schema.enum)return schema.enum[0];
    if(schema.type==="object")return Object.fromEntries(Object.entries(schema.properties||{}).map(([k,v])=>[k,initialValue(v)]));
    if(schema.type==="array")return Array.from({length:schema.minItems||0},()=>initialValue(schema.items));
    if(schema.type==="integer")return schema.minimum;
    return Array.isArray(schema.type)?null:"";
  }

  function revealFeature(control){
    for(let el=control.parentElement;el;el=el.parentElement)if(el.tagName==="DETAILS")el.open=true;
    control.focus({preventScroll:true});
    control.scrollIntoView({block:"center"});
  }
  function showInvalidFeature(entries,details,error){
    if(!details?.path)return;
    const path=details.path.replace(/^(?:input\.context\.)?agentTask\./,"");
    const controls=[...entries.querySelectorAll("[name]")];
    const exact=name=>controls.find(el=>el.name===name);
    let control=exact(path);
    if(details.reason==="MISSING_EVIDENCE"){
      const proofs=controls.filter(el=>el.name==="evidence."+path||el.name.startsWith("unknownReasons."+path+"."));
      control=proofs.find(el=>!el.value.trim())||proofs[0]||control;
    }
    if(!control)return;
    const label=control.labels[0]?.textContent||"Значение";
    error.textContent=(control.value.trim()?"Проверьте поле «":"Заполните поле «")+label+"».";
    control.setAttribute("aria-invalid","true");
    revealFeature(control);
  }
  function buildTaskForm(container,task){
    const support=make("details"),proof=make("div",null,"proof-fields");
    support.append(make("summary","Обоснования и источники"),proof);
    function control(schema,parent,key,path,label){
      const value=parent[key];
      const field=make("div",null,"field");
      if(schema.type==="array"){
        const title=make("h5",label);
        const items=make("div",null,"feature-items");
        function render(){
          items.replaceChildren();
          value.forEach((item,i)=>{
            const row=make("div",null,"feature-item");
            row.append(control(schema.items,value,i,path+"["+i+"]",label+" "+(i+1)));
            if(value.length>(schema.minItems||0)){
              row.append(button("Убрать",()=>{value.splice(i,1);render();renderProof();}));
            }
            items.append(row);
          });
        }
        render();
        field.append(title,items,button("Добавить",()=>{
          value.push(initialValue(schema.items));
          render();
          renderProof();
          const first=items.lastChild.querySelector("input,textarea,select");
          if(first)revealFeature(first);
        }));
      }else if(schema.type==="object"){
        const item=make("details",null,"feature-object");
        const caption=make("summary");
        const updateTitle=()=>{caption.textContent=value.description||value.name||value.key||value.id||label;};
        updateTitle();
        item.addEventListener("input",updateTitle);
        item.append(caption);
        for(const [name,child] of Object.entries(schema.properties)){
          item.append(control(child,value,name,path+"."+name,subfields[name]||name));
        }
        field.append(item);
      }else{
        const numeric=schema.type==="integer";
        const options=schema.enum||(numeric&&schema.maximum===3?[0,1,2,3]:null);
        const textArea=schema.maxLength>160;
        const el=make(options?"select":textArea?"textarea":"input");
        if(options){
          const labels=values[path.replace(/\[\d+\]$/,"")];
          for(const option of options){
            const text=labels?.[option]||optionNames[option]||option;
            el.append(new Option(text,option));
          }
        }else if(numeric){
          el.type="number";el.min=schema.minimum;el.max=schema.maximum;el.step=1;
        }else if(schema.maxLength)el.maxLength=schema.maxLength;
        el.id="feature-"+crypto.randomUUID();
        el.name=path;
        el.value=value??"";
        const caption=make("label",label);
        caption.htmlFor=el.id;
        el.addEventListener("input",()=>{
          parent[key]=numeric?(el.value===""?null:Number(el.value)):
            (Array.isArray(schema.type)&&!el.value.trim()?null:el.value);
        });
        if(!path.startsWith("evidence.")&&!path.startsWith("unknownReasons."))el.addEventListener("change",renderProof);
        field.append(caption);
        if(options){
          // Native pickers handle input. A separate text layer can wrap long Russian labels.
          const picker=make("div",null,"feature-picker");
          const valueLabel=make("span");
          valueLabel.setAttribute("aria-hidden","true");
          const syncValue=()=>{valueLabel.textContent=el.selectedOptions[0]?.text||"";};
          syncValue();
          el.addEventListener("input",syncValue);
          el.addEventListener("change",()=>{
            syncValue();
            if(document.activeElement===el)picker.scrollIntoView({block:"nearest"});
          });
          picker.append(valueLabel,el);
          field.append(picker);
        }else field.append(el);
      }
      return field;
    }
    const explanations={...task.evidence},unknowns={...task.unknownReasons};
    function renderProof(){
      proof.replaceChildren();
      task.evidence={};
      task.unknownReasons={};
      function add(path,isUnknown){
        const label=fields[path]?.[0]||path;
        if(isUnknown){
          const schema=taskSchema.properties.unknownReasons.additionalProperties;
          const item=unknowns[path]??=initialValue(schema);
          task.unknownReasons[path]=item;
          proof.append(control(schema,unknowns,path,"unknownReasons."+path,label+" · нет сведений"));
        }else{
          const schema=taskSchema.properties.evidence.additionalProperties;
          task.evidence[path]=explanations[path]??"";
          const field=control(schema,task.evidence,path,"evidence."+path,"Обоснование · "+label);
          field.addEventListener("input",()=>{explanations[path]=task.evidence[path];});
          proof.append(field);
        }
      }
      for(const [,paths] of groups)for(const path of paths){
        const value=path.split(".").reduce((o,k)=>o[k],task);
        if(Array.isArray(value)){
          if(!value.length)add(path);
          if(path==="verificationKinds")for(const kind of new Set(value))add(path+"."+kind);
        }else add(path,value===null||(value==="UNKNOWN"&&!["execution.modelId","execution.reasoningEffort"].includes(path)));
      }
      for(const boundary of task.systemBoundaries)for(const op of boundary.operations){
        const prefix="systemBoundaries["+boundary.id+"].operations["+op.id+"].";
        for(const [key,value] of Object.entries(op)){
          if(["id","description","evidence"].includes(key))continue;
          if(value==="UNKNOWN"||value==="PARTIAL")add(prefix+key,true);
        }
        if(op.action==="WRITE"&&op.idempotency==="NOT_APPLICABLE")add(prefix+"idempotency");
        if(op.authType==="OTHER")add(prefix+"authType");
      }
    }
    for(const [title,paths] of groups){
      const group=make("details");
      group.open=title==="Работа";
      group.append(make("summary",title));
      for(const path of paths){
        const keys=path.split("."),key=keys.at(-1),nested=keys.length>1;
        const schema=nested?taskSchema.properties.execution.properties[key]:taskSchema.properties[key];
        group.append(control(schema,nested?task.execution:task,key,path,fields[path][0]));
      }
      container.append(group);
    }
    renderProof();
    container.append(support);
  }
  function newPayload(planId,stepId){
    return {
      planId,stepId,assessmentId:crypto.randomUUID(),context:{},phase:"planning",
      method:{id:"agent-task-features",version:"4",scale:"agent-task-v4"},
      forecast:{status:"UNKNOWN",metric:"STEP_ACTIVE",lowerMs:null,upperMs:null,
        confidence:"UNKNOWN",basis:"Расчёт ATLM по признакам этапа.",sampleCount:0},
      approach:{description:"Ручная оценка этапа",rationale:"Признаки заполнены владельцем плана."},
      complexity:{status:"UNKNOWN",value:null,rationale:"По отдельным признакам этапа."},
      sources:[],unknowns:[],assumptions:[],dependencies:[]
    };
  }
  const pendingFeatures=new Map();
  window.addEventListener("plan-time-tracker:features",async event=>{
    const {planId,step,planned,deleted,command,refreshAcceptedPlan}=event.detail;
    const stepId=step.step_id;
    const dialog=make("dialog",null,"feature-dialog");
    dialog.setAttribute("aria-label","Признаки этапа");
    const header=make("header"),close=button("Закрыть",()=>dialog.close());
    const body=make("div","Загрузка…","feature-content"),footer=make("footer");
    const error=make("div",null,"form-error");
    error.setAttribute("role","alert");
    body.addEventListener("input",event=>{
      if(event.target.hasAttribute("aria-invalid")){
        event.target.removeAttribute("aria-invalid");
        error.textContent="";
      }
    });
    header.append(make("h2","Признаки этапа"),close);
    dialog.append(header,make("p",step.title,"muted"),body,error,footer);
    document.body.append(dialog);
    dialog.addEventListener("close",()=>dialog.remove(),{once:true});
    dialog.addEventListener("cancel",e=>{if(close.disabled)e.preventDefault();});
    dialog.showModal();
    async function submit(payload,version){
      if(close.disabled)return;
      error.textContent="";
      const entries=body.querySelector("fieldset");
      if(entries)entries.disabled=true;
      close.disabled=true;
      for(const control of footer.children)control.disabled=true;
      try{
        await command("RecordAssessment",payload,version);
      }catch(e){
        close.disabled=false;
        if(e.status>=400&&e.status<500&&e.code){
          pendingFeatures.delete(stepId);
          const stale=["VERSION_CONFLICT","ASSESSMENT_CONTEXT_CHANGED"].includes(e.code);
          error.textContent=stale?"Данные изменились. Откройте свежую версию и проверьте правку.":e.message;
          if(stale||!entries||!footer.querySelector(".primary")){
            footer.replaceChildren(button("Обновить данные",read));
          }else{
            entries.disabled=false;
            for(const control of footer.children)control.disabled=false;
            showInvalidFeature(entries,e.details,error);
          }
        }else{
          pendingFeatures.set(stepId,{payload,version});
          retry();
        }
        return;
      }
      pendingFeatures.delete(stepId);
      dialog.close();
      try{await refreshAcceptedPlan(planId,"Признаки сохранены. Прогноз пересчитан.");}
      catch{window.alert("Изменения сохранены. Не удалось обновить страницу.");}
    }
    function retry(){
      const {payload,version}=pendingFeatures.get(stepId);
      error.textContent="Сервер не подтвердил сохранение. Повторите тот же запрос.";
      footer.replaceChildren(button("Повторить",()=>submit(payload,version)));
    }
    if(pendingFeatures.has(stepId)){
      body.textContent="";
      retry();
      return;
    }
    async function read(){
      error.textContent="";
      footer.replaceChildren();
      let context;
      try{
        context=await api("/api/tracker/assessment",{method:"POST",body:JSON.stringify({planId,stepId})});
        if(context.planId!==planId||context.stepId!==stepId||!("latestAssessment" in context))throw new Error("Сервер не вернул признаки этапа.");
      }catch(e){
        body.textContent=e.message;
        footer.append(button("Повторить",read));
        return;
      }
      if(!dialog.open)return;
      const latest=context.latestAssessment;
      const input=latest?.payload??newPayload(planId,stepId);
      const original=input.context.agentTask;
      const version=latest?.revision??0;
      function overview(){
        body.replaceChildren();
        footer.replaceChildren();
        error.textContent="";
        if(original){
          body.append(make("p","Прогноз "+readable(latest.serverEstimation),"feature-summary"));
          if(context.assessmentReadiness.status!=="READY")body.append(make("p","Проверьте соответствие признаков текущим требованиям.","error"));
          addTaskFeatures(body,original);
          const details=body.querySelector("details");
          details.open=true;
          const raw=make("details");
          raw.append(make("summary","Все поля и обоснования"),make("pre",JSON.stringify(original,null,2)));
          body.append(raw);
        }else body.textContent="Признаки ещё не заполнены.";
        if(!deleted && context.stepFeatureEditsAvailable===false && (latest||!planned)){
          body.prepend(make("p","Редактирование станет доступно после обновления базы данных до версии 0035.","muted"));
        }else if(!deleted){
          const edit=button(original?"Редактировать":"Заполнить признаки",editor);
          edit.className="primary";
          footer.append(edit);
        }
        body.scrollTop=0;
      }
      function editor(){
        const task=original?.schemaVersion==="agent-task-v4"?structuredClone(original):initialValue(taskSchema);
        const entries=make("fieldset");
        body.replaceChildren(make("p","Прогноз пересчитается. Записанное время сохранится.","muted"),entries);
        buildTaskForm(entries,task);
        const cancel=button("Отмена",overview);
        const save=button("Сохранить признаки",()=>submit({
          ...input,expectedRequirementsDigest:context.currentRequirementsDigest,
          context:{...input.context,agentTask:task},...((latest||!planned)?{userDirected:true}:{}),
          predictionRequest:{method:"ATLM",methodVersion:1}
        },version));
        save.className="primary";
        footer.replaceChildren(cancel,save);
        body.scrollTop=0;
        entries.querySelector("input,select,textarea")?.focus({preventScroll:true});
      }
      overview();
    }
    await read();
  });
`;
