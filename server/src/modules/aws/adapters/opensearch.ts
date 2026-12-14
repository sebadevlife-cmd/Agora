import { AppError } from "../../../lib/errors.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";
import { awsCall, awsFailure } from "../transport.ts";
import { withAwsCall } from "../audit.ts";

// OpenSearch: dominio administrado (no Serverless) con SigV4, servicio «es».
// Primero búsqueda textual: multi_match sobre título y texto. Sin vectores.

export interface RubricReference {
  ref: string;
  title: string;
  excerpt: string;
  score?: number | null;
}

interface SearchBody {
  hits?: {
    hits?: Array<{
      _id?: string;
      _score?: number;
      _source?: { title?: string; text?: string };
      highlight?: Record<string, string[]>;
    }>;
  };
}

const domainHost = (connection: AwsConnectionRow, allowlist: AwsAllowlist): string => {
  const domain = allowlist.opensearch?.domainName;
  if (!domain) throw new AppError(403, "aws_index_not_allowed", "La conexión no tiene un índice de OpenSearch autorizado.");
  return `${domain}.${connection.region}.es.amazonaws.com`;
};

export async function searchRubric(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  query: string,
  size = 3
): Promise<{ index: string; domain: string; references: RubricReference[] }> {
  const index = allowlist.opensearch?.index;
  if (!index) throw new AppError(403, "aws_index_not_allowed", "La conexión no tiene un índice de OpenSearch autorizado.");
  const body = JSON.stringify({
    size,
    _source: ["title", "text"],
    query: { multi_match: { query, fields: ["title^2", "text"] } }
  });
  return withAwsCall(scope, { service: "opensearch", operation: "es.Search", resource: `${index}/_search` }, async () => {
    const response = await awsCall({
      service: "es",
      region: connection.region,
      method: "POST",
      host: domainHost(connection, allowlist),
      path: `/${index}/_search`,
      headers: { "content-type": "application/json" },
      body,
      credentials: session.credentials,
      operation: "es.Search",
      timeoutMs: 20_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "es.Search", response.body);
    let parsed: SearchBody;
    try {
      parsed = JSON.parse(response.body) as SearchBody;
    } catch {
      throw new AppError(502, "aws_opensearch_invalid_body", "OpenSearch devolvió una respuesta ilegible.");
    }
    const references = (parsed.hits?.hits ?? []).flatMap((hit): RubricReference[] => {
      if (!hit._id) return [];
      const text = hit._source?.text ?? "";
      const highlighted = hit.highlight ? Object.values(hit.highlight).flat()[0] : undefined;
      return [{
        ref: `${index}#${hit._id}`,
        title: hit._source?.title ?? hit._id,
        excerpt: (highlighted ?? text).slice(0, 400),
        score: typeof hit._score === "number" ? hit._score : null
      }];
    });
    return { index, domain: allowlist.opensearch!.domainName, references };
  });
}

/** Prueba funcional explícita: _search con size 0 sobre el índice autorizado. */
export async function pingIndex(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession
): Promise<{ ok: boolean; resource: string; detail: string }> {
  const index = allowlist.opensearch?.index;
  if (!index) throw new AppError(403, "aws_index_not_allowed", "La conexión no tiene un índice de OpenSearch autorizado.");
  return withAwsCall(scope, { service: "opensearch", operation: "es.SearchSize0", resource: `${index}/_search` }, async () => {
    const response = await awsCall({
      service: "es",
      region: connection.region,
      method: "POST",
      host: domainHost(connection, allowlist),
      path: `/${index}/_search`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ size: 0, query: { match_all: {} } }),
      credentials: session.credentials,
      operation: "es.SearchSize0",
      timeoutMs: 10_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "es.SearchSize0", response.body);
    return { ok: true, resource: index, detail: "El rol puede consultar el índice autorizado." };
  });
}
