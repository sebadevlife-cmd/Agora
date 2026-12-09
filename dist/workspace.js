(function(root){
"use strict";
const templates=[
["Marketing","department","Campañas, crecimiento y medición","marketing"],
["Producto","department","Discovery, roadmap y requisitos","producto"],
["Ventas","department","Pipeline y propuestas","ventas"],
["Soporte","department","Incidencias y conocimiento","soporte"],
["Legal","department","Revisión y riesgos","legal"],
["Talento","department","Selección y desarrollo","talento"],
["Dirección","department","Objetivos y decisiones","direccion"],
["Operaciones y finanzas","department","Procesos y presupuesto","operaciones-finanzas"],
["AI Factory","department","Diseño y entrega técnica","ai-factory"],
["Lanzamiento","project","Objetivos, entregables y responsables",""],
["Investigación","project","Pregunta, evidencia y conclusiones",""]
];
const normalize=x=>String(x??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
function filterPeople(people,query){return people.filter(p=>p.type==="agent"&&normalize([p.name,p.role,p.department,p.slug].join(" ")).includes(normalize(query)));}
function taskStem(text){
 return normalize(text).replace(/\s+[-—–]\s+(pendiente|en curso|en revision|en revisión|listo|hecho|bloqueado|bloqueada)\b.*$/,"").replace(/\s+@[\w.-]+/g,"").trim();
}
function taskStatus(text){
 const hit=normalize(text).match(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b/);
 if(!hit)return "";
 if(hit[1]==="listo"||hit[1]==="hecho")return "listo";
 if(hit[1].startsWith("bloquead"))return "bloqueado";
 if(hit[1]==="pendiente")return "pendiente";
 return "en curso";
}
function extractMinutes(messages){
 const result={decisions:[],tasks:[]};
 const seen=new Set();
 const push=(key,text,m,status,onlyUpdate)=>{
  const clean=String(text).replace(/\*\*/g,"").replace(/[_*`]/g,"").replace(/\s+/g," ").trim();
  if(clean.length<8||clean.length>220)return;
  if(key==="tasks"){
   const stem=taskStem(clean);
   const next=status||taskStatus(clean)||"pendiente";
   const prior=result.tasks.findIndex(item=>item.stem&&(item.stem===stem||(stem.length>18&&(item.stem.includes(stem)||stem.includes(item.stem)))));
   if(prior<0&&onlyUpdate)return;
   if(prior>=0){
    const previous=result.tasks[prior];
    result.tasks[prior]={text:clean,stem,status:next==="pendiente"&&previous.status&&previous.status!=="pendiente"?previous.status:next,messageId:m.id,author:m.author};
    return;
   }
   if(result.tasks.length>=24)return;
   result.tasks.push({text:clean,stem,status:next,messageId:m.id,author:m.author});
   return;
  }
  if(result[key].length>=24)return;
  const id=key+":"+normalize(clean);
  if(seen.has(id))return;
  seen.add(id);
  result[key].push({text:clean,messageId:m.id,author:m.author});
 };
 for(const m of messages){
  if(m.pending||!m.id)continue;
  for(const line of String(m.text||"").split("\n")){
   const labeled=line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(decisi[oó]n|acuerdo|tarea|acci[oó]n|avance)(?:\*\*)?\s*:\s*(.+)$/i);
   if(labeled){
    if(/^avance/i.test(labeled[1])){push("tasks",labeled[2],m,taskStatus(labeled[2])||(/bloquead|no pude/i.test(labeled[2])?"bloqueado":/implement|quedo|listo|registre|verificad/i.test(normalize(labeled[2]))?"listo":"en curso"),true);continue;}
    push(/^(tarea|acci)/i.test(labeled[1])?"tasks":"decisions",labeled[2],m);
    continue;
   }
   const box=line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.+)$/);
   if(box){push("tasks",box[2],m,box[1]===" "?"pendiente":"listo");continue;}
   if(m.authorType!=="agent")continue;
   const step=line.match(/^\s*\d+[\.\)]\s+(?:\*\*)?([^:*\n]{3,80}?)(?:\*\*)?\s*:\s*(.+)$/);
   if(step)push("tasks",step[1]+": "+step[2],m);
  }
 }
 const stop=new Set(["agora","backend","frontend","cambio","codigo","implementar","implementado","implemente","pruebas","automatizadas","servidor","mesa","tarea","avance","junto","respectivas","completa","integracion"]);
 const words=text=>normalize(text).split(/[^a-z0-9]+/).filter(w=>w.length>5&&!stop.has(w));
 const ordered=[...messages].filter(m=>m&&!m.pending&&m.id).sort((a,b)=>new Date(a.createdAt||0)-new Date(b.createdAt||0));
 for(const task of result.tasks){
  if(task.status&&task.status!=="pendiente")continue;
  const taskWords=words(task.stem||task.text);
  const start=ordered.findIndex(m=>m.id===task.messageId);
  let status="";
  for(const m of ordered.slice(Math.max(0,start+1))){
   if(m.author===task.author)continue;
   const shared=taskWords.filter(w=>words(m.text||"").includes(w));
   if(shared.length<2)continue;
   const folded=normalize(m.text||"");
   if(/bloquead|no pude|no llegue/.test(folded))status="bloqueado";
   else if(/implement|quedo|listo|registre|verificad|dejo el|deje el/.test(folded))status="listo";
   else if(/en curso|sigo con|estoy/.test(folded))status="en curso";
  }
  if(status)task.status=status;
 }
 const checks={typecheck:null,soul:null};
 let fixing=false;
 for(const m of ordered){
  const folded=normalize(m.text||"");
  const fail=/error|fall|discrepan|no paso|pendient|sigue dando|sigue fall/.test(folded);
  const ok=/codigo 0|en verde|ya paso|pasaron/.test(folded)&&!/no paso|no pasaron|sigue/.test(folded);
  if(/typecheck|typescript/.test(folded))checks.typecheck=fail?"fail":ok?"ok":checks.typecheck;
  if(/soul\.test|prueba de indice|prueba de soul|test de soul/.test(folded))checks.soul=fail?"fail":ok?"ok":checks.soul;
  if(/ajust|corrig|revis/.test(folded))fixing=true;
 }
 const gap=(text,status)=>{
  const stem=taskStem(text);
  if(result.tasks.some(item=>item.stem&&(item.stem===stem||item.stem.includes(stem)||stem.includes(item.stem))))return;
  result.tasks.push({text,stem,status,messageId:"check",author:""});
 };
 const gapStatus=fixing?"en curso":"pendiente";
 if(checks.typecheck==="fail")gap("Corregir los errores de typecheck",gapStatus);
 if(checks.soul==="fail")gap("Corregir la prueba de soul.test.ts",gapStatus);
 const rank={bloqueado:0,"en curso":1,pendiente:2,listo:3};
 result.tasks.sort((a,b)=>(rank[a.status]??2)-(rank[b.status]??2));
 const blob=result.tasks.map(item=>item.text).join(" ");
 let title="";
 if(/whatsapp/i.test(blob))title="Comunicador de WhatsApp";
 else {
  const named=blob.match(/\b(conector|comunicador|integraci[oó]n) de ([A-Za-zÁÉÍÓÚáéíóú0-9]+(?:\s+[A-Za-zÁÉÍÓÚáéíóú0-9]+){0,2})/i);
  if(named)title=named[1].charAt(0).toUpperCase()+named[1].slice(1)+" de "+named[2];
  else {
   const source=(result.tasks.find(item=>item.status!=="listo")||result.tasks[0])?.text||"";
   const clean=source.replace(/\s+[-—–]\s+(pendiente|en curso|listo|hecho|bloqueado|bloqueada)\b.*$/i,"").trim();
   title=clean.length>56?clean.slice(0,56).trim()+"…":clean;
  }
 }
 return {decisions:result.decisions,tasks:result.tasks,title};
}
function describe(value,depth=0){
 if(value==null)return "—";
 if(typeof value!=="object")return String(value);
 if(depth>=5)return JSON.stringify(value);
 if(Array.isArray(value))return value.map(v=>describe(v,depth+1)).join("\n");
 return Object.entries(value).map(([k,v])=>k+": "+describe(v,depth+1)).join("\n");
}
const factoryBrief = {
  name: "Acuerdo de desarrollo",
  headline: "Desarrollar Ágora desde Ágora",
  subtitle: "Para cada pedido, la persona responsable elige el nivel y define la prueba de éxito.",
  points: [
    "Nivel 1 · Trivial. Acotá el archivo o símbolo, aplicá el cambio y hacé una verificación rápida.",
    "Nivel 2 · Feature. Acordá el objetivo, el contrato afectado y una prueba que falle antes del cambio.",
    "Nivel 3 · Arquitectura. Aprobá la especificación, las interfaces, el ADR y el plan de reversión antes de implementar.",
    "Trabajá en una rama con snapshot. Usá Codeine para consultar el AST cuando esté disponible. Cualquier ampliación del contrato requiere revisión.",
    "Acordá un límite de iteraciones antes de empezar. Detenete al pasar la prueba o al agotar el límite y registrá la evidencia en la sala.",
    "Preferí workflows deterministas, contextos aislados por especialista, resultados estructurados y un único responsable de integrar escrituras.",
    "Validá permisos y organización en el servidor con privilegio mínimo. Ante errores, detené el flujo. Guardá un checkpoint y pedí aprobación humana antes de fusionar o desplegar.",
    "Elegí modelo por tarea, cargá herramientas bajo demanda y reutilizá instrucciones estables. Filtrá fuentes por organización y releé el estado antes de actuar.",
    "Validá esquemas y reglas de negocio con reintentos acotados. Revisá el diff y corré evaluaciones de regresión al cambiar prompts o modelos."
  ]
};
root.AgoraWorkspace=Object.freeze({templates,factoryBrief,filterPeople,extractMinutes,describe});
})(typeof window==="undefined"?globalThis:window);
