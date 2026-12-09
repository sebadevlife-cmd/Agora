import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { defineModule } from "../../lib/module.ts";
import { registerContextProvider } from "../agents/context.ts";
import { registerTool } from "../tools/registry.ts";
import { usableTools } from "../tools/service.ts";

type SymbolRow = {label:string;file:string;line:string;links:string[]};
type Index = {version:string;nodes:SymbolRow[]};
const file = "/data/agora-graphify/symbols.json";
let cached: {mtime:number;index:Index} | undefined;
const aliases: Record<string,string[]> = {
  herramienta:["usabletools","registertool"], herramientas:["usabletools","registertool"],
  permisos:["access","usabletools"], turno:["runagent"], salas:["rooms"], sala:["rooms"],
  modelos:["models"], agentes:["agents"], tareas:["tasks"], memoria:["memory"]
};
async function lookup(query:string) {
  const {mtimeMs} = await stat(file);
  if (cached?.mtime !== mtimeMs) cached = {mtime:mtimeMs,index:JSON.parse(await readFile(file,"utf8")) as Index};
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\d_]{3,}/gu) || [])]
    .filter(x=>!["para","del","por","una","las","los","que","con","como","the","and"].includes(x));
  const words = [...new Set(terms.flatMap(t=>[t,...(aliases[t] || [])]))];
  const matches = cached.index.nodes.map(node=>{
    const name=node.label.toLowerCase().replace(/\(\)$/,"");
    const path=node.file.toLowerCase();
    const score=words.reduce((sum,t)=>sum+(name===t?10:name.includes(t)?4:path.includes(t)?1:0),0);
    return {node,score};
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,5).map(x=>x.node);
  return {version:cached.index.version.slice(0,12),matches};
}

const tool = registerTool({
  id:"code.graph_query",name:"Consultar el mapa de código de Ágora",category:"knowledge",risk:"read",
  description:"Localiza símbolos TypeScript, rutas y llamadas en el servidor desplegado de Ágora. Buscá por símbolo o concepto.",
  input:z.object({query:z.string().trim().min(2).max(500)}).strict(),
  async handler({query}) { return {data:await lookup(query),summary:"Consulta al índice Graphify de Ágora"}; }
});
registerContextProvider({
  name:"graphify",order:85,
  async provide({db,room,role,config,instruction}) {
    if (!/graphify|repositorio|c[oó]digo|runtime|funci[oó]n|s[ií]mbolo|typescript|arquitectura|\b\w+\.ts\b|\b[a-z]+[A-Z][a-z]+\b/.test(instruction)) return null;
    if (!config.toolIds.includes(tool.id)) return null;
    const [access] = await usableTools(db,room.id,role,[tool.id]);
    if (!access || access.setting.requiresApproval) return null;
    try {
      const {matches,version}=await lookup(instruction);
      if (!matches.length) return null;
      return {key:"graphify",title:"Símbolos del servidor Ágora · "+version,
        content:matches.map(n=>n.label+" "+n.file+":"+n.line+" "+n.links.slice(0,2).join(", ")).join("\n")};
    } catch { return null; }
  }
});
export default defineModule({name:"graphify"});
