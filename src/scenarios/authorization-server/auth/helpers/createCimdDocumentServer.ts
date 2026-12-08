import express from 'express';

export interface CimdDocument {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  scope: string;
  token_endpoint_auth_method: string;
}

export interface CimdDocumentServer {
  /** Number of GETs served for each document since the server started. */
  fetches: { valid: number; mismatched: number };
  /** Resolves once the server is listening; rejects if the bind fails. */
  ready: Promise<void>;
  close: () => void;
}

/**
 * Serve the two Client ID Metadata Documents for the
 * authorization-server-cimd scenario (issue #620).
 *
 * The valid document's `client_id` matches the URL it is served from; the
 * mismatched document's `client_id` names the valid document's URL instead
 * of its own. The server records how often each document was fetched so the
 * scenario can tell a rejection after fetching apart from a document that
 * was never fetched.
 *
 * `pathPrefix` is the path part of the public base URL the documents are
 * served under (e.g. `/cimd` when the base URL is
 * `https://tunnel.example.com/cimd`); empty when the documents sit at the
 * root.
 */
export function startCimdDocumentServer(
  port: number,
  pathPrefix: string,
  validDocument: CimdDocument,
  mismatchedDocument: CimdDocument
): CimdDocumentServer {
  const app = express();
  const fetches = { valid: 0, mismatched: 0 };

  const prefix = pathPrefix.replace(/\/$/, '');
  app.get(`${prefix}/valid/client-metadata.json`, (_req, res) => {
    fetches.valid += 1;
    res.json(validDocument);
  });
  app.get(`${prefix}/mismatched/client-metadata.json`, (_req, res) => {
    fetches.mismatched += 1;
    res.json(mismatchedDocument);
  });

  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`CIMD document server started: http://127.0.0.1:${port}`);
  });

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', (err) =>
      reject(err instanceof Error ? err : new Error(String(err)))
    );
  });

  return {
    fetches,
    ready,
    close: () => {
      server.close();
    }
  };
}
