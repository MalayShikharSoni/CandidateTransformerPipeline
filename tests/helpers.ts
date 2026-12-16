import { readFileSync } from "node:fs";

/** Shape of fixtures/github-responses.json. */
export interface GitHubFixtures {
  full_profile: Record<string, unknown>;
  sparse_profile: Record<string, unknown>;
  not_found: Record<string, unknown>;
  full_profile_repos: Array<{ name: string; language: string | null }>;
}

/** The saved GitHub responses in fixtures/github-responses.json. */
export const githubFixtures = JSON.parse(
  readFileSync("fixtures/github-responses.json", "utf8"),
) as GitHubFixtures;

/** The URL a mocked fetch was called with, whatever form it was passed in. */
export function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/**
 * An offline GitHub: "linked-dev" has a profile, any other user is a 404, and
 * nothing reaches the network. Pass it to any run that might look someone up.
 */
export const LINKED_GITHUB_PROFILE = {
  login: "linked-dev",
  name: "Dee Example",
  bio: "Frontend lead. React, TypeScript, design systems.",
  html_url: "https://github.com/linked-dev",
  blog: "",
  location: "Lagos",
  email: null,
  company: null,
};

/**
 * A fake GitHub with no network: it knows one user, LINKED_GITHUB_PROFILE, and answers 404 for
 * anyone else.
 */
export const offlineGitHub = ((input: string | URL | Request) => {
  const url = requestUrl(input);
  /** A fake response with a JSON body. */
  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  if (url.startsWith("https://api.github.com/users/linked-dev/repos")) {
    return json([{ name: "design-kit", language: "TypeScript" }]);
  }
  if (url.startsWith("https://api.github.com/users/linked-dev")) {
    return json(LINKED_GITHUB_PROFILE);
  }
  return json({ message: "Not Found" }, 404);
}) as typeof fetch;
