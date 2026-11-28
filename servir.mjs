import { createServer } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(fileURLToPath(new URL("./dist/", import.meta.url)));
const host = "127.0.0.1";
const port = Number(process.env.PORT ?? 4187);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT debe ser un entero entre 1 y 65535.");
  process.exit(1);
}

const types = new Map(Object.entries({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
}));

function insideRoot(candidate) {
  const local = relative(root, candidate);
  return local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

function finish(response, status, text) {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(text);
}

const server = createServer(async (request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    return finish(response, 405, "Método no permitido.");
  }

  let pathname;
  try {
    pathname = decodeURIComponent(request.url.split("?")[0]);
  } catch {
    return finish(response, 400, "Ruta incorrecta.");
  }
  if (!pathname.startsWith("/") || pathname.includes("\\") || pathname.includes(":") ||
      pathname.includes("\0") || pathname.split("/").includes("..")) {
    return finish(response, 400, "Ruta incorrecta.");
  }

  const target = resolve(root, pathname === "/" ? "index.html" : "." + pathname);
  if (!insideRoot(target)) return finish(response, 404, "Archivo no encontrado.");
  try {
    const actual = await realpath(target);
    if (!insideRoot(actual)) return finish(response, 404, "Archivo no encontrado.");
    const info = await stat(actual);
    if (!info.isFile()) return finish(response, 404, "Archivo no encontrado.");
    const body = request.method === "GET" ? await readFile(actual) : null;
    response.writeHead(200, {
      "Content-Type": types.get(extname(actual).toLowerCase()) ?? "application/octet-stream",
      "Content-Length": body?.length ?? info.size,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-cache"
    });
    response.end(body);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) {
      return finish(response, 404, "Archivo no encontrado.");
    }
    finish(response, 500, "Error al leer el archivo.");
  }
});

server.on("error", (error) => {
  console.error(error.code === "EADDRINUSE"
    ? "El puerto ya está en uso. Elegí otro puerto con PORT."
    : error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => console.log(`Ágora está disponible en http://${host}:${port}/`));
