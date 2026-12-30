/**
 * Who gets an app's message. Only people who may open the app now, always:
 * 1. a person's own token: that person, whatever the message says;
 * 2. the app's token and a named person (user name, then email, then the app's own id of them): that person; a name
 *    nobody or more than one person has, or one who may not open the app: the admins, never everyone;
 * 3. no name: the app's audience, everyone or the admins; `audience=admins` in the address may narrow it, never widen.
 * Pure: the admission lease and the box's people are given.
 */
import { evaluateAdmission, type AdmissionProjection } from "../../../../shared/admission";
import type { AppNotifyPerson, NotifyAudience, NotifyDirectoryPerson } from "../../../../shared/app-notify";
import type { NotifyMessage } from "./shapes";

export interface RecipientFacts {
  admission: Pick<AdmissionProjection, "policy" | "principals">;
  /** The box's people from YouEye ID; null: not told yet. */
  directory: readonly NotifyDirectoryPerson[] | null;
  audience: NotifyAudience;
  /** The app's own ids of people. */
  accounts: ReadonlyArray<Pick<AppNotifyPerson, "id" | "account">>;
}

/** `directory`: who is an admin or has that name is not known yet; the app is asked to try again. */
export type Recipients = { people: string[] } | { missing: "directory" };

const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();

export function admittedPeople(admission: RecipientFacts["admission"]): string[] {
  return admission.principals.filter((person) => evaluateAdmission(admission.policy, person).allowed).map((person) => person.id);
}

export function recipients(
  sender: { person: string } | "app", message: Pick<NotifyMessage, "to" | "toId" | "adminsOnly">, facts: RecipientFacts,
): Recipients {
  const admitted = new Set(admittedPeople(facts.admission));
  if (sender !== "app") return { people: admitted.has(sender.person) ? [sender.person] : [] };
  const named = Boolean(message.to || message.toId);
  if (!named && !message.adminsOnly && facts.audience === "everyone") return { people: [...admitted] };
  if (!facts.directory) return { missing: "directory" };
  const admins = () => ({ people: facts.directory!.filter((person) => person.admin && admitted.has(person.id)).map((person) => person.id) });
  if (!named) return admins();
  let found: string[] = [];
  if (message.to) {
    const to = message.to;
    found = facts.directory.filter((person) => same(person.username, to)).map((person) => person.id);
    if (found.length === 0) found = facts.directory.filter((person) => person.email && same(person.email, to)).map((person) => person.id);
  } else {
    found = facts.accounts.filter((person) => person.account === message.toId).map((person) => person.id);
  }
  return found.length === 1 && admitted.has(found[0]) ? { people: found } : admins();
}
