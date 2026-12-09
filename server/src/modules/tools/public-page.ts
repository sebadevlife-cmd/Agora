import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

function publicAddress(address: string) {
  const [a,b,c] = address.split(".").map(Number);
  return isIP(address) === 4 && a !== undefined && b !== undefined && a > 0 && a < 224 &&
    ![10,127].includes(a) && !(a===100 && b>=64 && b<=127) && !(a===169 && b===254) &&
    !(a===172 && b>=16 && b<=31) && !(a===192 && (b===168 || b===0 || (b===88 && c===99))) &&
    !(a===198 && (b===18 || b===19 || (b===51 && c===100))) && !(a===203 && b===0 && c===113) &&
    !["116.203.134.115","159.69.44.204"].includes(address);
}

export async function readPublicPage(start: URL) {
  let page = start;
  const signal = AbortSignal.timeout(10000);
  for (let hop=0; hop<4; hop++) {
    if (page.protocol !== "https:" || page.port || page.username || page.password || isIP(page.hostname) ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(page.hostname)) throw new Error("Se requiere una página HTTPS pública.");
    const addresses = await resolve4(page.hostname);
    if (!addresses.length || !addresses.every(publicAddress)) throw new Error("El destino no es público.");
    // Conectar a la dirección validada evita una segunda resolución DNS.
    const res = await new Promise<IncomingMessage>((ok, fail) => {
      request({hostname:addresses[0],servername:page.hostname,path:page.pathname+page.search,
        headers:{Host:page.host,Accept:"text/html,text/plain,text/markdown"},agent:false,signal},ok)
        .on("error",fail).end();
    });
    const status = res.statusCode ?? 0;
    if ([301,302,303,307,308].includes(status) && res.headers.location) {
      res.destroy();
      page = new URL(res.headers.location,page);
      continue;
    }
    const mime=(res.headers["content-type"] || "").split(";")[0]?.trim();
    if (status!==200 || !["text/html","text/plain","text/markdown"].includes(mime || "")) {
      res.destroy(); throw new Error("Página no disponible como texto público (HTTP "+status+").");
    }
    const chunks:Buffer[]=[];
    let remaining=512000;
    for await (const chunk of res) {
      const bytes=Buffer.from(chunk).subarray(0,remaining);
      chunks.push(bytes); remaining-=bytes.length;
      if (!remaining) break;
    }
    let text=Buffer.concat(chunks).toString("utf8");
    if (mime==="text/html") text=text.replace(/<(script|style|head)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi," ")
      .replace(/<[^>]+>/g," ").replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/\s+/g," ").trim();
    if (!text.trim()) throw new Error("La página no contiene texto legible.");
    return {url:page.href,text:text.slice(0,24000),limited:!remaining || text.length>24000};
  }
  throw new Error("La página tiene demasiadas redirecciones.");
}
