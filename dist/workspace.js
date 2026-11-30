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
function extractMinutes(messages){
 const result={decisions:[],tasks:[]};
 const seen=new Set();
 const push=(key,text,m)=>{
  const clean=String(text).replace(/\*\*/g,"").replace(/[_*`]/g,"").replace(/\s+/g," ").trim();
  if(clean.length<8||clean.length>220)return;
  if(key==="tasks"){
   const stem=taskStem(clean);
   const prior=result.tasks.findIndex(item=>item.stem&&(item.stem===stem||(stem.length>18&&(item.stem.includes(stem)||stem.includes(item.stem)))));
   if(prior>=0){result.tasks[prior]={text:clean,stem,messageId:m.id,author:m.author};return;}
   if(result.tasks.length>=24)return;
   result.tasks.push({text:clean,stem,messageId:m.id,author:m.author});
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
   if(labeled){push(/^(tarea|acci|avance)/i.test(labeled[1])?"tasks":"decisions",labeled[2],m);continue;}
   const box=line.match(/^\s*[-*]\s+\[(?: |x|X)\]\s+(.+)$/);
   if(box){push("tasks",box[1],m);continue;}
   if(m.authorType!=="agent")continue;
   const step=line.match(/^\s*\d+[\.\)]\s+(?:\*\*)?([^:*\n]{3,80}?)(?:\*\*)?\s*:\s*(.+)$/);
   if(step)push("tasks",step[1]+": "+step[2],m);
  }
 }
 const stop=new Set(["agora","backend","frontend","cambio","codigo","implementar","implementado","implemente","pruebas","automatizadas","servidor","mesa","tarea","avance","junto","respectivas","completa","integracion"]);
 const words=text=>normalize(text).split(/[^a-z0-9]+/).filter(w=>w.length>5&&!stop.has(w));
 const ordered=[...messages].filter(m=>m&&!m.pending&&m.id).sort((a,b)=>new Date(a.createdAt||0)-new Date(b.createdAt||0));
 for(const task of result.tasks){
  if(/\b(listo|hecho|en curso|bloqueado|bloqueada|pendiente)\b/.test(normalize(task.text)))continue;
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
  if(status)task.text=task.text+" — "+status;
 }
 return result;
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
