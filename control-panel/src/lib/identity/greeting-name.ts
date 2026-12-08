/** The name a person is greeted by: their first name, else their full name, else their username (as the dashboard does). */
export function greetingName(person: { first_name?: string | null; name?: string | null } | null, username: string): string {
  return person?.first_name?.trim() || person?.name?.trim() || username;
}
