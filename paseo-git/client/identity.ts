/**
 * Author identities for the commit list. Git records an identity as
 * "name + email", and one name can hide several (work vs. personal mail,
 * a tool committing on someone's behalf), so the panel keys, colours and
 * filters authors by the pair and only spells out the email when a name
 * is ambiguous.
 */

import type { CommitSummary } from "../shared/types";

/** "name <email>" in git's own notation; doubles as the author filter value. */
export function identityKey(name: string, email: string): string {
  return `${name} <${email}>`;
}

export interface AuthorIdentity {
  /** Stable filter value; see identityKey. */
  key: string;
  name: string;
  email: string;
  /** Bare name while unambiguous, "name <email>" once the name covers several emails. */
  label: string;
  /** Commits under this identity in the loaded log. */
  count: number;
}

/**
 * Counts commits per identity and labels each one: a name shared by several
 * emails shows as "name <email>" so the list and the author filter can tell
 * them apart, every other name stays bare. Most commits first, ties keep log
 * order (the sort is stable).
 */
export function collectAuthors(commits: readonly CommitSummary[]): AuthorIdentity[] {
  const emailsByName = new Map<string, Set<string>>();
  const stats = new Map<string, { name: string; email: string; count: number }>();
  for (const commit of commits) {
    let emails = emailsByName.get(commit.authorName);
    if (!emails) {
      emails = new Set();
      emailsByName.set(commit.authorName, emails);
    }
    emails.add(commit.authorEmail);

    const key = identityKey(commit.authorName, commit.authorEmail);
    const entry = stats.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      stats.set(key, { name: commit.authorName, email: commit.authorEmail, count: 1 });
    }
  }

  const authors: AuthorIdentity[] = [];
  for (const [key, entry] of stats) {
    const ambiguous = (emailsByName.get(entry.name)?.size ?? 0) > 1;
    authors.push({ ...entry, key, label: ambiguous ? key : entry.name });
  }
  return authors.sort((a, b) => b.count - a.count);
}

/** True when another identity created the commit (rebase, cherry-pick, a tool committing for the author). */
export function committerDiffers(
  commit: Pick<CommitSummary, "authorName" | "authorEmail" | "committerName" | "committerEmail">,
): boolean {
  return commit.authorName !== commit.committerName || commit.authorEmail !== commit.committerEmail;
}
