/**
 * The front page's sections below the top, in the order they are fetched
 * as the scroll comes near (/home/<part>, HomeSection.astro). The first two
 * are yours alone, signed in.
 */
export const HOME_PARTS = ['to-rate', 'new', 'noticed', 'charts', 'rated', 'genres', 'added'] as const;
export type HomePart = (typeof HOME_PARTS)[number];

const OWNER_ONLY: readonly HomePart[] = ['to-rate', 'new'];

export function homeParts(isOwner: boolean): HomePart[] {
  return HOME_PARTS.filter((p) => isOwner || !OWNER_ONLY.includes(p));
}

export function isHomePart(value: string | undefined): value is HomePart {
  return (HOME_PARTS as readonly string[]).includes(value ?? '');
}
