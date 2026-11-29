(function(root){
"use strict";
const normalize=x=>String(x??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
function filterPeople(people,query){return people.filter(p=>p.type==="agent"&&normalize([p.name,p.role,p.department,p.slug].join(" ")).includes(normalize(query)));}
function extractMinutes(messages){
 const result={decisions:[],tasks:[]};
 for(const m of messages){
  if(m.pending||!m.id)continue;
  for(const line of String(m.text||"").split("\n")){
   const match=line.match(/^\s*(?:[-*]\s*)?(decisi[oó]n|acuerdo|tarea|acci[oó]n)\s*:\s*(.+)$/i);
   if(!match)continue;
   const key=/^(tarea|acci)/i.test(match[1])?"tasks":"decisions";
   result[key].push({text:match[2].trim(),messageId:m.id,author:m.author});
  }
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
root.AgoraWorkspace=Object.freeze({filterPeople,extractMinutes,describe});
})(typeof window==="undefined"?globalThis:window);
