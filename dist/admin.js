window.openAgoraAdmin = function openAdmin(){
 const api=window.AgoraApi.api,d=document.createElement("dialog");
 d.className="ag-dialog ag-admin";d.setAttribute("aria-labelledby","admin-title");
 d.innerHTML=`<div class="ag-shell"><header class="ag-head"><div><h2 id="admin-title">Administración</h2><p>Empresa, Soul y proveedores de la organización</p></div><button class="ag-close" aria-label="Cerrar">×</button></header><nav class="admin-tabs" role="tablist"><button type="button" data-tab="company" aria-selected="true">Empresa</button><button type="button" data-tab="models" aria-selected="false">Modelos</button></nav><div class="admin-panel" data-panel="company"><div class="admin-split"><form id="company" class="ag-form"><h3>Datos de la empresa</h3><label class="ag-field">Nombre<input name="name" required maxlength="120"></label><label class="ag-field">Qué hace<textarea name="summary" rows="3" maxlength="1000"></textarea></label><h3>Soul de la organización</h3><p class="admin-note">Las salas lo heredan hasta que escriben el suyo. Los agentes lo leen en cada respuesta.</p><label class="ag-field">Propósito<textarea name="purpose" rows="2" maxlength="1000"></textarea></label><label class="ag-field">Principios <small>uno por línea</small><textarea name="principles" rows="4"></textarea></label><label class="ag-field">Rituales <small>nombre | cadencia | qué hacemos</small><textarea name="rituals" rows="3"></textarea></label><label class="ag-field">Definición de terminado <small>una condición por línea</small><textarea name="qualityBar" rows="3"></textarea></label><label class="ag-field">Tono y voz<textarea name="voice" rows="2" maxlength="1000"></textarea></label><label class="ag-field">Cómo decidimos <small>una regla por línea</small><textarea name="decisionRules" rows="3"></textarea></label><label class="ag-field">Manifiesto<textarea name="markdown" rows="6" maxlength="40000"></textarea></label><div class="ag-actions"><button class="ag-primary">Guardar empresa</button></div></form><div class="ag-form"><h3>Conocimiento de la empresa</h3><p class="admin-note">Pegá un texto o subí un documento. Los agentes lo buscan por palabras en cualquier sala. De un PDF se guarda el archivo; para que lo citen, pegá el texto.</p><form id="org-text" class="ag-form"><label class="ag-field">Título<input name="title" required maxlength="200"></label><label class="ag-field">Texto<textarea name="body" required rows="6" maxlength="80000" placeholder="Pegá o escribí el texto de la empresa"></textarea></label><div class="ag-actions"><button class="ag-primary">Guardar texto</button></div></form><form id="org-file"><label class="ag-field">Documento<input type="file" name="file"></label><div class="ag-actions"><button class="ag-primary">Subir documento</button></div></form><div id="org-docs" class="admin-scroll"></div></div></div></div><div class="admin-panel" data-panel="models" hidden><div class="ag-form"><label class="ag-field">Conexiones<select id="connections"></select></label><button class="muted-btn" id="probe">Probar conexión</button><button class="muted-btn" id="refresh-models">Actualizar modelos disponibles</button><button class="muted-btn" id="discover-local">Detectar servidores locales</button><form id="provider" class="ag-form"><h3>Conectar proveedor</h3><label class="ag-field">Proveedor<select name="kind"></select></label><label class="ag-field">Nombre de la conexión<input required name="name" maxlength="80"></label><label class="ag-field">URL del servicio<input type="url" name="url"></label><label class="ag-field">Clave API<input type="password" name="key" autocomplete="new-password"></label><div class="ag-actions"><button class="ag-primary">Guardar conexión</button></div></form><form id="routing" class="ag-form"><h3>Modelos para los agentes</h3><label class="ag-field">Modelo principal<select name="primary"></select></label><label class="ag-field">Modelo de respaldo<select name="fallback"></select></label><label class="ag-field">Agregar modelo manual de la conexión seleccionada<input name="manual" placeholder="Identificador exacto del modelo"></label><button type="button" class="muted-btn" id="add-model">Agregar modelo a la lista</button><small>En modo automático, cada agente ordena los modelos según su especialidad y prueba el siguiente si falla. Las preferencias explícitas de cada agente tienen prioridad.</small><div class="ag-actions"><button type="submit" class="ag-primary">Guardar selección</button></div></form></div></div><p role="status" aria-live="polite"></p></div></div>`;
 document.body.append(d);d.showModal();
 const q=s=>d.querySelector(s),form=q("#provider"),routing=q("#routing"),selector=q("#connections"),status=q("[role=status]");
 const kind=form.elements.kind;let kinds,providers,settings,serverDefault; const modelsByConnection=new Map();
 q(".ag-close").onclick=()=>d.close();d.onclose=()=>d.remove();
 async function run(fn){const controls=[...d.querySelectorAll("form button,#probe,#refresh-models,#discover-local")];controls.forEach(b=>b.disabled=true);status.textContent="Procesando…";try{status.textContent=await fn();}catch(e){status.textContent=e.message;}finally{controls.forEach(b=>b.disabled=false);q("#probe").disabled=q("#add-model").disabled=!selector.value;routing.querySelector("[type=submit]").disabled=!settings;}}
 function defaults(){const k=kinds.find(x=>x.kind===kind.value); form.elements.name.value=k.displayName;form.elements.url.value=k.defaultBaseUrl||"";form.elements.key.required=k.requiresKey===true;}
 function model(){const p=providers.find(x=>x.id===selector.value);if(p?.source==="db"){kind.value=p.kind;defaults();form.elements.name.value=p.name;form.elements.url.value=p.baseUrl||"";} form.elements.key.value="";syncMode();}
 async function refresh(id){const response=await api.get("/model-providers");providers=response.providers;selector.replaceChildren(...providers.map(p=>new Option(`${p.name} (${p.source==="env"?"entorno":"bóveda"})`,p.id)));if(id)selector.value=id;model();renderModels();}
  function renderModels(){
   const choices=new Map();
   for(const p of providers||[]){
     if(!p.enabled)continue;
     const list=modelsByConnection.get(p.id) || p.discoveredModels || [];
     for(const item of list){if(item?.id)choices.set(p.id+"/"+item.id,p.name+" · "+(item.name||item.id));}
   }
   const current=[settings?.config?.defaultModel || serverDefault,...(settings?.config?.fallbacks||[])].filter(Boolean);
   for(const ref of current)if(!choices.has(ref))choices.set(ref,ref+" (configurado)");
   const primary=routing.elements.primary.value||settings?.config?.defaultModel||serverDefault||"auto";
   const fallback=routing.elements.fallback.value||settings?.config?.fallbacks?.[0]||"";
   for(const [select,empty] of [[routing.elements.primary,"Elegí un modelo"],[routing.elements.fallback,"Sin respaldo"]]){
     select.replaceChildren(new Option(empty,""), ...(select === routing.elements.primary ? [new Option("Automático por especialidad","auto")] : []), ...[...choices].filter(([ref])=>ref!=="auto").map(([ref,label])=>new Option(label,ref)));
   }
   routing.elements.primary.value=primary==="auto"||choices.has(primary)?primary:"";
   routing.elements.fallback.value=choices.has(fallback)?fallback:"";
 }
 q("#add-model").onclick=()=>{
   const p=providers?.find(x=>x.id===selector.value), id=routing.elements.manual.value.trim();
   if(!p||!id){status.textContent="Elegí una conexión e ingresá el identificador del modelo.";return;}
   const list=modelsByConnection.get(p.id)||p.discoveredModels||[];
   modelsByConnection.set(p.id,[...list,{id}]);renderModels();
   routing.elements.primary.value=p.id+"/"+id;
   routing.elements.manual.value="";status.textContent="Modelo agregado. Guardá la selección para activarlo.";
 }; function matching(){return providers?.find(p=>p.source==="db"&&p.name.toLowerCase()===form.elements.name.value.trim().toLowerCase());}
 function syncMode(){
   const existing=matching();
   const editing=existing?.kind===kind.value;
   form.querySelector("h3").textContent=editing?"Editar conexión":"Conectar proveedor";
   form.querySelector("button").textContent=editing?"Actualizar conexión":"Guardar conexión";
   form.elements.key.placeholder=editing&&existing.hasCredential?"Clave guardada · escribí otra para reemplazarla":"Ingresá la clave del proveedor";
   form.elements.key.required=!editing&&kinds.find(k=>k.kind===kind.value)?.requiresKey===true;
 }
 kind.onchange=()=>{defaults();form.elements.key.value="";const p=matching();if(p?.kind===kind.value){selector.value=p.id;model();}syncMode();};
 form.elements.name.oninput=syncMode;selector.onchange=()=>{defaults();model();};
 q("#probe").onclick=()=>run(async()=>{const {result}=await api.post(`/model-providers/${encodeURIComponent(selector.value)}/test`);if(result.ok&&Array.isArray(result.models)){modelsByConnection.set(selector.value,result.models);renderModels();}return result.ok?`Conexión verificada en ${result.latencyMs} ms. ${result.models===null?"El proveedor no devolvió una lista de modelos.":result.models.length+" modelos detectados."}`:`Falló la prueba (${result.error?.kind||"proveedor"}). ${result.error?.kind==="rate_limit"?"Esperá antes de reintentar.":result.error?.kind==="provider_quota"?"Revisá el saldo o el plan de tu cuenta.":"Revisá la configuración del proveedor."}`;});
 form.onsubmit=e=>{e.preventDefault();run(async()=>{const fields=form.elements;const key=fields.key.value.trim();const existing=matching();if(existing&&existing.kind!==kind.value)throw Error("Ese nombre corresponde a otro proveedor. Elegí otro nombre.");const payload={kind:kind.value,name:fields.name.value.trim(),...(fields.url.value&&{baseUrl:fields.url.value}),...(key&&{apiKey:key})};const {provider}=existing?await api.put("/model-providers/"+encodeURIComponent(existing.id),payload):await api.post("/model-providers",payload);fields.key.value="";await refresh(provider.id);try{const {result}=await api.post("/model-providers/"+encodeURIComponent(provider.id)+"/test");if(result.ok&&Array.isArray(result.models)){modelsByConnection.set(provider.id,result.models);renderModels();return "Conexión guardada. Modelos detectados: "+result.models.length+".";}return result.ok?"Conexión guardada. El proveedor no devolvió una lista; podés agregar un modelo manualmente.":"Conexión guardada. La detección falló: "+(result.error?.kind||"error del proveedor")+". Probá la conexión para volver a intentar.";}catch(error){return "Conexión guardada. No se pudieron detectar modelos: "+error.message;}});};
 routing.onsubmit=e=>{e.preventDefault();run(async()=>{
   const primary=routing.elements.primary.value, fallback=routing.elements.fallback.value;
   if(!primary)throw Error("Elegí un modelo principal.");
   if(primary===fallback)throw Error("Elegí un modelo de respaldo diferente.");
   const previous=settings.config.fallbacks||[];
   const rest=previous.slice(1).filter(ref=>ref!==primary&&ref!==fallback);
   settings=await api.put("/model-routing",{version:settings.version,routing:{...settings.config,defaultModel:primary,fallbacks:fallback?[fallback,...rest]:rest}});
   return "Modelos guardados.";
 });};
 async function loadInventory(force){
   const {inventory}=await api.get("/model-providers/available"+(force?"?refresh=true":""));
   for(const entry of inventory)modelsByConnection.set(entry.id,entry.models);
   renderModels();
   const detected=inventory.reduce((total,entry)=>total+(entry.status==="detected"?entry.models.length:0),0);
   const unavailable=inventory.filter(entry=>entry.status==="unavailable").length;
   return detected+" modelos detectados."+ (unavailable?" "+unavailable+" conexiones sin listado disponible.":"");
 }
 q("#refresh-models").onclick=()=>run(()=>loadInventory(true));
 q("#discover-local").onclick=()=>run(async()=>{
   const {saved}=await api.post("/model-providers/discover-local",{save:true});
   await refresh(saved[0]?.id);
   return saved.length ? saved.length+" conexiones locales guardadas. "+await loadInventory(true)
     : "No encontramos servidores en el equipo o en los hosts configurados.";
 });
 run(async()=>{const [catalog,route]=await Promise.all([api.get("/model-providers/kinds"),api.get("/model-routing")]);settings=route;serverDefault=route.serverDefault;kinds=catalog.kinds;kind.replaceChildren(...kinds.map(k=>new Option(k.displayName,k.kind)));defaults();await refresh();return await loadInventory(false);});
};
