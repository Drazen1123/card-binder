// Which game the app is showing: Pokémon or Magic: The Gathering.
//
// The two are separate portfolios. Magic items and collections are marked `game: 'mtg'`;
// anything without the mark is Pokémon (everything saved before Magic existed). The app only
// ever shows, values, charts and scans the game that is switched on, and the scanner only
// compares against that game's cards. The choice is remembered on each phone.

const KEY = 'binder.game';

export const GAME_LABELS = { pokemon: 'Pokémon', mtg: 'Magic' };
export const gameOf = (x) => (x?.game === 'mtg' ? 'mtg' : 'pokemon');

let current = localStorage.getItem(KEY) === 'mtg' ? 'mtg' : 'pokemon';
const paint = () => document.body?.classList.toggle('game-mtg', current === 'mtg');
paint();

export const game = () => current;
export const isMtg = () => current === 'mtg';
/** Has this phone ever picked a game? (A friend who only has Magic cards starts on Magic.) */
export const chosen = () => localStorage.getItem(KEY) != null;

export function setGame(g) {
  current = g === 'mtg' ? 'mtg' : 'pokemon';
  localStorage.setItem(KEY, current);
  paint();
}
