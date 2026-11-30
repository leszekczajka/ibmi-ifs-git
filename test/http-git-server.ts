/**
 * Minimal smart-HTTP git server with Basic authentication, using `git http-backend` as CGI.
 * Lets the tests exercise real authentication failures and the askpass flow.
 */
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { AddressInfo } from "node:net";

export interface GitHttpServer {
  url: string;
  close(): Promise<void>;
  requests: { authorized: boolean }[];
}

export async function startGitHttpServer(projectRoot: string, user: string, password: string): Promise<GitHttpServer> {
  const requests: { authorized: boolean }[] = [];
  const expected = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const authorized = req.headers.authorization === expected;
    requests.push({ authorized });
    if (!authorized) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      res.end("unauthorized");
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.replace(/^\?/, ""),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_USER: user,
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", d => chunks.push(d));
    child.on("close", () => {
      const out = Buffer.concat(chunks);
      const sep = out.indexOf("\r\n\r\n");
      const headerText = out.subarray(0, sep).toString("latin1");
      const body = out.subarray(sep + 4);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of headerText.split("\r\n")) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        const name = line.substring(0, i).trim();
        const value = line.substring(i + 1).trim();
        if (name.toLowerCase() === "status") status = parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.end(body);
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
