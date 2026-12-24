import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";

// `curl -d` labels JSON as a form, and Ollama reads it all the same. A web page
// can send that label to any address without the browser asking first, so
// requests from one, which always have an Origin, still need the JSON type.
const mayBeJson = (req: Request): boolean =>
  req.headers.origin === undefined || Boolean(req.is("application/json"));

function requireBody(req: Request, _res: Response, next: NextFunction): void {
  next(
    req.body === undefined
      ? Object.assign(new Error("Missing JSON request body"), { status: 400 })
      : undefined,
  );
}

/** Reads a JSON request body, also without `Content-Type: application/json`. */
export const jsonBody: RequestHandler[] = [
  express.json({ limit: "50mb", type: (req) => mayBeJson(req as Request) }),
  requireBody,
];
