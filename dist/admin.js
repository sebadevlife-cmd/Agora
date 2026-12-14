window.openAgoraAdmin = function openAdmin(){
 const api=window.AgoraApi.api,d=document.createElement("dialog");
 d.className="ag-dialog ag-admin";d.setAttribute("aria-labelledby","admin-title");
 d.innerHTML=`<div class="ag-shell"><header class="ag-head"><div><h2 id="admin-title">Administración</h2><p>Empresa, salas, conectores, bóveda y proveedores de la organización</p></div><button class="ag-close" aria-label="Cerrar">×</button></header><nav class="admin-tabs" role="tablist"><button type="button" data-tab="company" aria-selected="true">Empresa</button><button type="button" data-tab="rooms" aria-selected="false">Salas</button><button type="button" data-tab="connectors" aria-selected="false">Conectores</button><button type="button" data-tab="aws" aria-selected="false">AWS</button><button type="button" data-tab="vault" aria-selected="false">Bóveda</button><button type="button" data-tab="models" aria-selected="false">Modelos</button></nav><div class="admin-panel" data-panel="company"><div class="admin-split"><form id="company" class="ag-form"><h3>Datos de la empresa</h3><label class="ag-field">Nombre<input name="name" required maxlength="120"></label><label class="ag-field">Qué hace<textarea name="summary" rows="3" maxlength="1000"></textarea></label><h3>Soul de la organización</h3><p class="admin-note">Las salas lo heredan hasta que escriben el suyo. Los agentes lo leen en cada respuesta.</p><label class="ag-field">Propósito<textarea name="purpose" rows="2" maxlength="1000"></textarea></label><label class="ag-field">Principios <small>uno por línea</small><textarea name="principles" rows="4"></textarea></label><label class="ag-field">Rituales <small>nombre | cadencia | qué hacemos</small><textarea name="rituals" rows="3"></textarea></label><label class="ag-field">Definición de terminado <small>una condición por línea</small><textarea name="qualityBar" rows="3"></textarea></label><label class="ag-field">Tono y voz<textarea name="voice" rows="2" maxlength="1000"></textarea></label><label class="ag-field">Cómo decidimos <small>una regla por línea</small><textarea name="decisionRules" rows="3"></textarea></label><label class="ag-field">Manifiesto<textarea name="markdown" rows="6" maxlength="40000"></textarea></label><div class="ag-actions"><button class="ag-primary">Guardar empresa</button></div></form><div class="ag-form"><h3>Conocimiento de la empresa</h3><p class="admin-note">Pegá un texto o subí un documento. Los agentes lo buscan por palabras en cualquier sala. De un PDF se guarda el archivo; para que lo citen, pegá el texto.</p><form id="org-text" class="ag-form"><label class="ag-field">Título<input name="title" required maxlength="200"></label><label class="ag-field">Texto<textarea name="body" required rows="6" maxlength="80000" placeholder="Pegá o escribí el texto de la empresa"></textarea></label><div class="ag-actions"><button class="ag-primary">Guardar texto</button></div></form><form id="org-file"><label class="ag-field">Documento<input type="file" name="file"></label><div class="ag-actions"><button class="ag-primary">Subir documento</button></div></form><div id="org-docs" class="admin-scroll"></div></div></div></div><div class="admin-panel" data-panel="rooms" hidden><div class="ag-form"><h3>Salas</h3><p class="admin-note">Eliminar borra la conversación, la mesa y los archivos de esa sala. No se puede deshacer.</p><div id="admin-rooms" class="admin-scroll"></div></div></div><div class="admin-panel" data-panel="models" hidden><div class="ag-form"><label class="ag-field">Conexiones<select id="connections"></select></label><button class="muted-btn" id="probe">Probar conexión</button><button class="muted-btn" id="refresh-models">Actualizar modelos disponibles</button><button class="muted-btn" id="discover-local">Detectar servidores locales</button><form id="provider" class="ag-form"><h3>Conectar proveedor</h3><label class="ag-field">Proveedor<select name="kind"></select></label><label class="ag-field">Nombre de la conexión<input required name="name" maxlength="80"></label><label class="ag-field">URL del servicio<input type="url" name="url"></label><label class="ag-field">Clave API<input type="password" name="key" autocomplete="new-password"></label><div class="ag-actions"><button class="ag-primary">Guardar conexión</button></div></form><form id="routing" class="ag-form"><h3>Modelos para los agentes</h3><label class="ag-field">Modelo principal<select name="primary"></select></label><label class="ag-field">Modelo de respaldo<select name="fallback"></select></label><label class="ag-field">Agregar modelo manual de la conexión seleccionada<input name="manual" placeholder="Identificador exacto del modelo"></label><button type="button" class="muted-btn" id="add-model">Agregar modelo a la lista</button><small>En modo automático, cada agente ordena los modelos según su especialidad y prueba el siguiente si falla. Las preferencias explícitas de cada agente tienen prioridad.</small><div class="ag-actions"><button type="submit" class="ag-primary">Guardar selección</button></div></form></div></div><div class="admin-panel" data-panel="connectors" hidden><div class="ag-form"><h3>Conectores</h3><p class="admin-note">Cada credencial entra cifrada a la bóveda y no vuelve a mostrarse. No la pegues en el chat. Los modelos de lenguaje se cargan en Modelos.</p><div id="admin-connectors" class="connector-groups"></div></div></div><div class="admin-panel" data-panel="aws" hidden><div class="ag-form"><h3>AWS</h3><p class="admin-note">Una cuenta, siete servicios y listas permitidas por conexión. Las credenciales se piden con STS AssumeRole y un ExternalId propio; nunca se guardan claves de acceso en la base, en el chat ni en los registros.</p><p class="admin-note" id="aws-status" role="status"></p><div id="admin-aws"></div></div></div><div class="admin-panel" data-panel="vault" hidden><form id="vault" class="ag-form"><h3>Bóveda</h3><p class="admin-note">El valor se guarda cifrado y no vuelve a mostrarse. Los servicios de la app se cargan en Conectores. Acá quedan los secretos que no tienen tarjeta.</p><label class="ag-field">Nombre<input name="name" required maxlength="63" pattern="[a-z0-9][a-z0-9_.-]{0,62}" placeholder="github.token" list="vault-names" autocomplete="off"></label><datalist id="vault-names"><option value="github.token"></option><option value="git.token"></option><option value="n8n.api_key"></option><option value="deploy.hook_url"></option><option value="deploy.token"></option><option value="ssh.private_key"></option></datalist><label class="ag-field">Para qué es<input name="description" maxlength="300" placeholder="Token de GitHub de la fábrica"></label><label class="ag-field">Valor<input type="password" name="value" required autocomplete="new-password" maxlength="16384"></label><div class="ag-actions"><button class="ag-primary">Guardar secreto</button></div></form><div id="vault-list" class="admin-scroll"></div></div><p role="status" aria-live="polite"></p></div>`;
 document.body.append(d);d.showModal();
 const q=s=>d.querySelector(s),form=q("#provider"),routing=q("#routing"),selector=q("#connections"),status=q("[role=status]");
 const kind=form.elements.kind;let kinds,providers,settings,serverDefault; const modelsByConnection=new Map();
 q(".ag-close").onclick=()=>d.close();d.onclose=()=>d.remove();
 async function run(fn,box){const target=box||status;const controls=[...d.querySelectorAll("form button,#probe,#refresh-models,#discover-local")];controls.forEach(b=>b.disabled=true);target.textContent="Procesando…";try{target.textContent=await fn();}catch(e){target.textContent=e.message;}finally{controls.forEach(b=>b.disabled=false);q("#probe").disabled=q("#add-model").disabled=!selector.value;routing.querySelector("[type=submit]").disabled=!settings;}}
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
 q("#probe").onclick=()=>run(async()=>{const {result}=await api.post(`/model-providers/${encodeURIComponent(selector.value)}/test`);if(result.ok&&Array.isArray(result.models)){modelsByConnection.set(selector.value,result.models);renderModels();}return result.ok?`Conexión verificada en ${result.latencyMs} ms. ${result.models===null?"El proveedor no devolvió una lista de modelos.":result.models.length+" modelos detectados."}`:`Falló la prueba (${result.error?.kind||"proveedor"}). ${result.error?.message||"Revisá la configuración del proveedor."}`;});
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
 const company=q("#company");
 let soulVersion=0;
 const lines=value=>String(value||"").split(/\n/).map(item=>item.trim()).filter(Boolean);
 const ritualsTo=list=>(list||[]).map(ritual=>[ritual.name,ritual.cadence,ritual.description].filter(Boolean).join(" | ")).join("\n");
 const ritualsFrom=value=>lines(value).map(line=>{const [name,cadence,description]=line.split("|").map(item=>item.trim());return {name,cadence:cadence||"",description:description||""};}).filter(ritual=>ritual.name);
 const esc=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[ch]));
 function paintDocs(documents){
  const box=q("#org-docs");
  if(!documents.length){box.innerHTML=`<p class="admin-note">Todavía no hay documentos de la empresa.</p>`;return;}
  box.innerHTML=`<ul class="admin-docs">${documents.map(doc=>`<li><div><strong>${esc(doc.title)}</strong><small>${doc.kind==="file"?esc(doc.fileName||"archivo"):"texto"}</small>${doc.excerpt?`<p>${esc(doc.excerpt)}</p>`:""}</div><button type="button" class="ag-quiet" data-doc="${esc(doc.id)}">Quitar</button></li>`).join("")}</ul>`;
 }
 async function loadCompany(){
  const [profile,soul,docs]=await Promise.all([api.get("/organization"),api.get("/soul/default"),api.get("/org-documents")]);
  const fields=soul.soul.fields||{};
  company.elements.name.value=profile.organization.name||"";
  company.elements.summary.value=profile.organization.summary||"";
  company.elements.purpose.value=fields.purpose||"";
  company.elements.principles.value=(fields.principles||[]).join("\n");
  company.elements.rituals.value=ritualsTo(fields.rituals);
  company.elements.qualityBar.value=(fields.qualityBar||[]).join("\n");
  company.elements.voice.value=fields.voice||"";
  company.elements.decisionRules.value=(fields.decisionRules||[]).join("\n");
  company.elements.markdown.value=soul.soul.markdown||"";
  soulVersion=soul.soul.version||0;
  paintDocs(docs.documents||[]);
 }
 // --- AWS ------------------------------------------------------------------
 const AWS_SERVICE_LABELS={s3:"S3",opensearch:"OpenSearch",bedrock:"Bedrock",apigw:"API Gateway",lambda:"Lambda",sagemaker:"SageMaker",dynamodb:"DynamoDB"};
 const AWS_SERVICE_HINTS={s3:"s3:GetObject sobre los prefijos autorizados",opensearch:"es:ESHttpPost y es:ESHttpGet sobre el dominio y el índice",bedrock:"bedrock:InvokeModel del modelo autorizado (Converse)",apigw:"execute-api:Invoke sobre una ruta fija con autenticación IAM",lambda:"lambda:InvokeFunction lo tiene API Gateway, no Ágora",sagemaker:"sagemaker:InvokeEndpoint lo tiene el rol de Lambda",dynamodb:"dynamodb:PutItem y GetItem los tiene el rol de Lambda; Ágora sólo lee"};
 let awsById=new Map();
 function awsFormMarkup(){
  return `<h3>Conectar una cuenta de AWS</h3>
   <p class="admin-note">Credenciales temporales por STS AssumeRole, con un ExternalId propio de esta conexión. El bootstrap va cifrado a la bóveda y no se vuelve a mostrar. Ágora no invoca Lambda ni el endpoint de SageMaker: los ejecuta el rol de la función.</p>
   <label class="ag-field">Nombre<input name="name" required maxlength="80"></label>
   <label class="ag-field">Región<input name="region" required value="us-east-1" pattern="[a-z]{2}(-gov)?-[a-z]+-[0-9]"></label>
   <label class="ag-field">ARN del rol<input name="roleArn" required placeholder="arn:aws:iam::123456789012:role/agora-connector"></label>
   <label class="ag-field">Bootstrap del principal de Ágora<input type="password" name="bootstrap" autocomplete="new-password" placeholder="accessKeyId:secretAccessKey[:sessionToken] o JSON"><small>Sólo se escribe al crear o rotar. No se muestra nunca.</small></label>
   <h3>Servicios</h3><div>${Object.keys(AWS_SERVICE_LABELS).map(id=>`<label class="ag-field"><input type="checkbox" name="svc-${id}" checked> <strong>${AWS_SERVICE_LABELS[id]}</strong> <small>${AWS_SERVICE_HINTS[id]}</small></label>`).join("")}</div>
   <h3>Listas permitidas</h3>
   <label class="ag-field">Bucket<input name="bucket" placeholder="agora-demo-bucket"></label>
   <label class="ag-field">Prefijos autorizados <small>uno por línea</small><textarea name="prefixes" rows="2" placeholder="simulaciones/clinica-2026/"></textarea></label>
   <label class="ag-field">Dominio de OpenSearch<input name="osDomain" placeholder="agora-demo-search"></label>
   <label class="ag-field">Índice<input name="osIndex" placeholder="rubricas"></label>
   <label class="ag-field">Modelo de Bedrock<input name="bedrockModel" placeholder="amazon.nova-lite-v1:0"></label>
   <label class="ag-field">Id de la API<input name="apiId" placeholder="a1b2c3d4e5"></label>
   <label class="ag-field">Stage<input name="apiStage" placeholder="prod"></label>
   <label class="ag-field">Ruta fija<input name="apiPath" placeholder="/normalize"></label>
   <label class="ag-field">Función Lambda<input name="lambdaName" placeholder="agora-normalize"></label>
   <label class="ag-field">Endpoint de SageMaker<input name="smEndpoint" placeholder="agora-return-scorer"></label>
   <label class="ag-field">Tabla de DynamoDB<input name="ddbTable" placeholder="agora_returns"></label>
   <div class="ag-actions"><button type="submit" class="ag-primary">Guardar conector</button><button type="button" class="ag-quiet" data-aws="cancel">Cancelar edición</button></div>`;
 }
 function awsButton(label,action){const button=document.createElement("button");button.type="button";button.className="ag-quiet";button.dataset.aws=action;button.textContent=label;return button;}
 function awsServiceLines(test){
  const list=document.createElement("div");
  for(const check of test.services||[]){const line=document.createElement("div");line.textContent=(AWS_SERVICE_LABELS[check.service]||check.service)+": "+check.status;list.append(line);}
  if(test.principalArn){const line=document.createElement("div");line.textContent="Principal de Ágora: "+test.principalArn;list.append(line);}
  return list;
 }
 function awsPolicyDetails(policies){
  const fragment=document.createDocumentFragment();
  for(const [title,policy] of [["Política de confianza",policies.trust],["Permisos del rol de Ágora",policies.connection],["Rol de la función Lambda",policies.lambdaRole]]){
   const details=document.createElement("details");
   const summary=document.createElement("summary");summary.textContent=title;
   const pre=document.createElement("pre");pre.textContent=JSON.stringify(policy,null,2);
   const copy=document.createElement("button");copy.type="button";copy.className="ag-quiet";copy.textContent="Copiar";copy.dataset.awsCopy=pre.textContent;
   details.append(summary,pre,copy);fragment.append(details);
  }
  return [fragment];
 }
 function awsCard(item){
  const card=document.createElement("article");card.className="connector-card";card.dataset.connection=item.id;
  const head=document.createElement("header");
  const title=document.createElement("strong");title.textContent=item.name;
  const state=document.createElement("span");state.className="connector-state"+(item.enabled?" is-on":"");state.textContent=item.enabled?"Habilitado":"Deshabilitado";
  head.append(title,state);
  const meta=document.createElement("p");meta.textContent=item.region+" · "+item.roleArn;
  const services=document.createElement("p");services.textContent=Object.keys(AWS_SERVICE_LABELS).filter(id=>item.services[id]).map(id=>AWS_SERVICE_LABELS[id]).join(" · ")||"Sin servicios habilitados";
  const ext=document.createElement("p");ext.textContent="ExternalId "+item.externalId;
  const actions=document.createElement("div");actions.className="ag-actions";
  actions.append(awsButton("Probar conexión","test"),awsButton("Prueba funcional","probe"),awsButton("Políticas IAM","policies"),awsButton("Editar","edit"),awsButton(item.enabled?"Deshabilitar":"Habilitar","toggle"));
  const probeSelect=document.createElement("select");probeSelect.dataset.awsProbe="1";
  for(const id of Object.keys(AWS_SERVICE_LABELS))probeSelect.append(new Option(AWS_SERVICE_LABELS[id],id));
  const status=document.createElement("p");status.className="admin-note";status.setAttribute("role","status");
  card.append(head,meta,services,ext,actions,probeSelect,status);
  return card;
 }
 async function loadAws(){
  const [connectionsResponse,roomsResponse]=await Promise.all([api.get("/aws/connections"),api.get("/org/rooms")]);
  const connections=connectionsResponse.connections||[];
  awsById=new Map(connections.map(item=>[item.id,item]));
  const root=q("#admin-aws");
  root.replaceChildren();
  const form=document.createElement("form");form.id="aws-form";form.className="ag-form";form.innerHTML=awsFormMarkup();
  root.append(form);
  wireAwsForm(form);
  const grant=document.createElement("form");grant.id="aws-grant";grant.className="ag-form";
  grant.innerHTML=`<h3>Asignar a una sala</h3><p class="admin-note">La sala necesita los siete servicios del flujo para correrlo. Los agentes se eligen en el panel AWS de la sala.</p><label class="ag-field">Sala<select name="roomId">${(roomsResponse.rooms||[]).map(room=>`<option value="${room.id}">${esc(room.name)}</option>`).join("")}</select></label><label class="ag-field">Conexión<select name="connectionId">${connections.map(item=>`<option value="${item.id}">${esc(item.name)}</option>`).join("")}</select></label><div>${Object.keys(AWS_SERVICE_LABELS).map(id=>`<label class="ag-field"><input type="checkbox" name="grant-${id}" checked> ${AWS_SERVICE_LABELS[id]}</label>`).join("")}</div><div class="ag-actions"><button type="submit" class="ag-primary">Guardar capacidades</button></div>`;
  root.append(grant);
  wireAwsGrant(grant);
  if(!connections.length){const note=document.createElement("p");note.className="admin-note";note.textContent="Todavía no hay una cuenta de AWS conectada.";root.append(note);return;}
  const grid=document.createElement("div");grid.className="connector-grid";
  for(const item of connections)grid.append(awsCard(item));
  root.append(grid);
 }
 function fillAwsForm(item){
  const form=q("#aws-form");if(!form)return;
  const fields=form.elements;
  form.dataset.id=item.id;
  fields.name.value=item.name;fields.region.value=item.region;fields.roleArn.value=item.roleArn;fields.bootstrap.value="";
  fields.bucket.value=item.allowlist.buckets?.[0]?.name||"";
  fields.prefixes.value=(item.allowlist.buckets?.[0]?.prefixes||[]).join("\n");
  fields.osDomain.value=item.allowlist.opensearch?.domainName||"";fields.osIndex.value=item.allowlist.opensearch?.index||"";
  fields.bedrockModel.value=item.allowlist.bedrock?.modelId||"";
  const route=(item.allowlist.apiRoutes||[])[0]||{};
  fields.apiId.value=route.apiId||"";fields.apiStage.value=route.stage||"";fields.apiPath.value=route.path||"";fields.lambdaName.value=route.lambdaFunction||"";
  fields.smEndpoint.value=(item.allowlist.sagemakerEndpoints||[])[0]||"";fields.ddbTable.value=(item.allowlist.dynamodbTables||[])[0]||"";
  for(const id of Object.keys(AWS_SERVICE_LABELS))fields["svc-"+id].checked=Boolean(item.services[id]);
  fields.name.focus();
 }
 function wireAwsForm(form){
  form.onsubmit=event=>{
   event.preventDefault();
   const fields=form.elements;
   const services={};for(const id of Object.keys(AWS_SERVICE_LABELS))services[id]=Boolean(fields["svc-"+id]?.checked);
   const allowlist={buckets:[],apiRoutes:[],sagemakerEndpoints:[],dynamodbTables:[]};
   if(fields.bucket.value.trim())allowlist.buckets.push({name:fields.bucket.value.trim(),prefixes:lines(fields.prefixes.value)});
   if(fields.osDomain.value.trim()&&fields.osIndex.value.trim())allowlist.opensearch={domainName:fields.osDomain.value.trim(),index:fields.osIndex.value.trim()};
   if(fields.bedrockModel.value.trim())allowlist.bedrock={modelId:fields.bedrockModel.value.trim()};
   if(fields.apiId.value.trim())allowlist.apiRoutes.push({key:"normalize_return",apiId:fields.apiId.value.trim(),stage:fields.apiStage.value.trim()||"prod",method:"POST",path:fields.apiPath.value.trim()||"/normalize",lambdaFunction:fields.lambdaName.value.trim()||"agora-normalize"});
   if(fields.smEndpoint.value.trim())allowlist.sagemakerEndpoints.push(fields.smEndpoint.value.trim());
   if(fields.ddbTable.value.trim())allowlist.dynamodbTables.push(fields.ddbTable.value.trim());
   const payload={name:fields.name.value.trim(),region:fields.region.value.trim(),roleArn:fields.roleArn.value.trim(),services,allowlist};
   const bootstrap=fields.bootstrap.value.trim();if(bootstrap)payload.bootstrap=bootstrap;
   const id=form.dataset.id;
   run(async()=>{
    if(id)await api.put("/aws/connections/"+encodeURIComponent(id),payload);else await api.post("/aws/connections",payload);
    form.reset();delete form.dataset.id;await loadAws();
    return "Conector AWS guardado. Copiá la política de confianza en la cuenta y probá la conexión.";
   },q("#aws-status"));
  };
 }
 function wireAwsGrant(form){
  form.onsubmit=event=>{
   event.preventDefault();
   const data=new FormData(form);
   const roomId=String(data.get("roomId")||"");
   const connectionId=String(data.get("connectionId")||"");
   const services=Object.keys(AWS_SERVICE_LABELS).filter(id=>data.get("grant-"+id));
   if(!connectionId)throw Error("Elegí una conexión de AWS.");
   run(async()=>{
    await api.put("/rooms/"+encodeURIComponent(roomId)+"/aws/grants",{connectionId,services});
    return "Capacidades asignadas a la sala.";
   },q("#aws-status"));
  };
 }
 q("#admin-aws").onclick=event=>{
  const copy=event.target.closest("[data-aws-copy]");
  if(copy){if(navigator.clipboard)navigator.clipboard.writeText(copy.dataset.awsCopy||"");return;}
  const button=event.target.closest("button[data-aws]");
  if(!button)return;
  if(button.dataset.aws==="cancel"){const form=q("#aws-form");form.reset();delete form.dataset.id;return;}
  const card=button.closest("[data-connection]");
  if(!card)return;
  const item=awsById.get(card.dataset.connection);
  if(!item)return;
  const status=card.querySelector("[role=status]");
  const action=button.dataset.aws;
  if(action==="edit"){fillAwsForm(item);return;}
  if(action==="policies"){
   run(async()=>{const {policies}=await api.get("/aws/connections/"+item.id+"/policies");status.replaceChildren(...awsPolicyDetails(policies));return "Políticas IAM listas para copiar.";},q("#aws-status"));
   return;
  }
  if(action==="toggle"){
   run(async()=>{await api.put("/aws/connections/"+item.id,{enabled:!item.enabled});await loadAws();return item.enabled?"Conector deshabilitado: no admite corridas nuevas.":"Conector habilitado.";},q("#aws-status"));
   return;
  }
  if(action==="test"){
   run(async()=>{const {test}=await api.post("/aws/connections/"+item.id+"/test",{});if(test.ok)status.replaceChildren(awsServiceLines(test));else status.textContent="La prueba falló: "+(test.error?.message||"sin detalle");return test.ok?`Conexión verificada en ${test.latencyMs} ms. Los servicios quedan configurados, sin verificar.`:`La prueba falló: ${test.error?.message||"sin detalle"}`;},q("#aws-status"));
   return;
  }
  if(action==="probe"){
   const service=card.querySelector("[data-aws-probe]").value;
   run(async()=>{const {probe}=await api.post("/aws/connections/"+item.id+"/probe",{service});status.textContent=(AWS_SERVICE_LABELS[service]||service)+": "+probe.status+". "+probe.detail;return probe.ok?`${AWS_SERVICE_LABELS[service]||service} verificado.`:`${AWS_SERVICE_LABELS[service]||service}: ${probe.status}.`;},q("#aws-status"));
  }
 };
 async function loadSecrets(){
  const {secrets}=await api.get("/secrets");
  const box=q("#vault-list");
  box.replaceChildren();
  if(!secrets.length){const note=document.createElement("p");note.className="admin-note";note.textContent="No hay secretos guardados.";box.append(note);return;}
  const ul=document.createElement("ul");ul.className="admin-docs";
  for(const secret of secrets){
   const li=document.createElement("li");
   const text=document.createElement("div");
   const title=document.createElement("strong");title.textContent=secret.name;
   const detail=document.createElement("p");detail.textContent=secret.description||"Guardado. El valor no se muestra.";
   text.append(title,detail);
   const button=document.createElement("button");button.type="button";button.className="ag-quiet";button.textContent="Quitar";button.dataset.secret=secret.name;
   li.append(text,button);ul.append(li);
  }
  box.append(ul);
 }
 q(".admin-tabs").onclick=event=>{
  const tab=event.target.closest("[data-tab]");
  if(!tab)return;
  for(const button of q(".admin-tabs").querySelectorAll("[data-tab]"))button.setAttribute("aria-selected",String(button===tab));
  for(const panel of d.querySelectorAll("[data-panel]"))panel.hidden=panel.dataset.panel!==tab.dataset.tab;
  if(tab.dataset.tab==="vault")run(async()=>{await loadSecrets();return "Bóveda al día.";});
  if(tab.dataset.tab==="rooms")run(async()=>{await loadRooms();return "Salas al día.";});
  if(tab.dataset.tab==="connectors")run(async()=>{await loadConnectors();return "Conectores al día.";});
  if(tab.dataset.tab==="aws")run(async()=>{await loadAws();return "Conector AWS al día.";},q("#aws-status"));
 };
 async function loadRooms(){
  const {rooms}=await api.get("/org/rooms");
  const box=q("#admin-rooms");
  box.replaceChildren();
  if(!rooms.length){const note=document.createElement("p");note.className="admin-note";note.textContent="No hay salas.";box.append(note);return;}
  const ul=document.createElement("ul");ul.className="admin-docs";
  for(const room of rooms){
   const li=document.createElement("li");
   const text=document.createElement("div");
   const title=document.createElement("strong");title.textContent=room.name;
   const detail=document.createElement("small");
   detail.textContent=(room.kind==="department"?"Departamento":"Proyecto")+(room.archivedAt?" · archivada":"");
   text.append(title,detail);
   const button=document.createElement("button");
   button.type="button";button.className="ag-quiet";button.textContent="Eliminar";
   button.dataset.room=room.id;button.dataset.name=room.name;
   li.append(text,button);ul.append(li);
  }
  box.append(ul);
 }
 q("#admin-rooms").onclick=event=>{
  const button=event.target.closest("[data-room]");
  if(!button)return;
  const name=button.dataset.name||"esta sala";
  if(!window.confirm("¿Eliminar «"+name+"»? Se borra la conversación, la mesa y los archivos. No se puede deshacer."))return;
  run(async()=>{
   await api.del("/rooms/"+encodeURIComponent(button.dataset.room));
   window.dispatchEvent(new CustomEvent("agora-room-deleted",{detail:{id:button.dataset.room}}));
   await loadRooms();
   return "Sala eliminada.";
  });
 };
 async function loadConnectors(){
  const {connectors}=await api.get("/connectors");
  const root=q("#admin-connectors");
  root.replaceChildren();
  let current="";
  let grid;
  for(const item of connectors){
   if(item.group!==current){
    current=item.group;
    const section=document.createElement("section");
    const heading=document.createElement("h3");
    heading.textContent=item.group;
    grid=document.createElement("div");
    grid.className="connector-grid";
    section.append(heading,grid);
    root.append(section);
   }
   const card=document.createElement("form");
   card.className="connector-card";
   card.dataset.connector=item.id;
   card.dataset.name=item.name;
   const head=document.createElement("header");
   const title=document.createElement("strong");
   title.textContent=item.name;
   const state=document.createElement("span");
   state.className="connector-state"+(item.status==="conectado"?" is-on":"");
   state.textContent=item.status==="conectado"?"Conectado":"Sin conectar";
   head.append(title,state);
   const summary=document.createElement("p");
   summary.textContent=item.summary;
   card.append(head,summary);
   for(const field of item.fields){
    const label=document.createElement("label");
    label.className="ag-field";
    label.append(document.createTextNode(field.label));
    const input=document.createElement(field.multiline?"textarea":"input");
    if(!field.multiline){input.type="password";input.autocomplete="new-password";}
    else input.rows=4;
    input.dataset.secret=field.name;
    input.dataset.saved=field.saved?"1":"";
    input.placeholder=field.saved?"Guardado · escribí otro para reemplazar":field.hint;
    input.maxLength=16384;
    label.append(input);
    card.append(label);
   }
   const actions=document.createElement("div");
   actions.className="ag-actions";
   const save=document.createElement("button");
   save.className="ag-primary";
   save.type="submit";
   save.textContent="Guardar";
   actions.append(save);
   if(item.fields.some(field=>field.saved)){
    const remove=document.createElement("button");
    remove.type="button";
    remove.className="ag-quiet";
    remove.dataset.disconnect=item.id;
    remove.textContent="Quitar";
    actions.append(remove);
   }
   card.append(actions);
   grid.append(card);
  }
 }
 q("#admin-connectors").onclick=event=>{
  const button=event.target.closest("[data-disconnect]");
  if(!button)return;
  const card=button.closest("form");
  const name=card.dataset.name||"este conector";
  if(!window.confirm("¿Quitar las credenciales de «"+name+"»? Dejan de usarse en las salas."))return;
  const names=[...card.querySelectorAll("[data-saved='1']")].map(input=>input.dataset.secret);
  run(async()=>{
   for(const secret of names)await api.del("/secrets/"+encodeURIComponent(secret));
   await loadConnectors();
   return "Conector desconectado.";
  });
 };
 q("#admin-connectors").onsubmit=event=>{
  event.preventDefault();
  const card=event.target;
  run(async()=>{
   const filled=[...card.querySelectorAll("[data-secret]")].filter(input=>input.value.trim());
   if(!filled.length)throw Error("Escribí la credencial que querés guardar.");
   for(const input of filled){
    await api.put("/secrets/"+encodeURIComponent(input.dataset.secret),{value:input.value,description:card.dataset.name||""});
    input.value="";
   }
   await loadConnectors();
   return "Conector guardado.";
  });
 };
 q("#vault").onsubmit=event=>{event.preventDefault();run(async()=>{
  const fields=q("#vault").elements;
  const name=fields.name.value.trim();
  await api.put("/secrets/"+encodeURIComponent(name),{value:fields.value.value,description:fields.description.value.trim()});
  fields.value.value="";
  await loadSecrets();
  return "Secreto guardado.";
 });};
 q("#vault-list").onclick=event=>{
  const button=event.target.closest("[data-secret]");
  if(!button)return;
  run(async()=>{
   await api.del("/secrets/"+encodeURIComponent(button.dataset.secret));
   await loadSecrets();
   return "Secreto quitado.";
  });
 };
 company.onsubmit=event=>{event.preventDefault();run(async()=>{
  const fields=company.elements;
  const {organization}=await api.put("/organization",{name:fields.name.value.trim(),summary:fields.summary.value.trim()});
  try{
   const saved=await api.put("/soul/default",{baseVersion:soulVersion,markdown:fields.markdown.value,note:"Edición desde administración",fields:{
    purpose:fields.purpose.value.trim(),principles:lines(fields.principles.value),rituals:ritualsFrom(fields.rituals.value),
    qualityBar:lines(fields.qualityBar.value),voice:fields.voice.value.trim(),decisionRules:lines(fields.decisionRules.value)
   }});
   soulVersion=saved.soul.version;
  }catch(error){
   if(error.status!==409)throw error;
   await loadCompany();
   throw Error("El Soul cambió mientras lo editabas. Recargamos la última versión.");
  }
  fields.name.value=organization.name;
  return "Empresa guardada.";
 });};
 q("#org-text").onsubmit=event=>{event.preventDefault();run(async()=>{
  const text=q("#org-text");
  await api.post("/org-documents",{title:text.elements.title.value.trim(),body:text.elements.body.value.trim()});
  text.reset();
  paintDocs((await api.get("/org-documents")).documents||[]);
  return "Texto guardado.";
 });};
 q("#org-file").onsubmit=event=>{event.preventDefault();run(async()=>{
  const input=q("#org-file").elements.file;
  if(!input.files?.[0])throw Error("Elegí un archivo para subir.");
  const body=new FormData();
  body.append("title",input.files[0].name);
  body.append("file",input.files[0]);
  await api.post("/org-documents",body);
  q("#org-file").reset();
  paintDocs((await api.get("/org-documents")).documents||[]);
  return "Documento subido.";
 });};
 q("#org-docs").onclick=event=>{
  const button=event.target.closest("[data-doc]");
  if(!button)return;
  run(async()=>{
   await api.del("/org-documents/"+encodeURIComponent(button.dataset.doc));
   paintDocs((await api.get("/org-documents")).documents||[]);
   return "Documento quitado.";
  });
 };
 run(async()=>{const [catalog,route]=await Promise.all([api.get("/model-providers/kinds"),api.get("/model-routing")]);settings=route;serverDefault=route.serverDefault;kinds=catalog.kinds;kind.replaceChildren(...kinds.map(k=>new Option(k.displayName,k.kind)));defaults();await refresh();const inventory=await loadInventory(false);await loadCompany();return inventory;});
};
