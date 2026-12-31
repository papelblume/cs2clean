// The flag of the country on a player's Steam profile, shown between their name and their ranks. Windows doesn't draw
// emoji flags, so these are the SVGs of the country-flag-icons package (MIT), bundled into the app: nothing is fetched.

const DIR = "../../node_modules/country-flag-icons/3x2";

const FLAGS = import.meta.glob("../../node_modules/country-flag-icons/3x2/*.svg", {
  eager: true, query: "?url", import: "default",
}) as Record<string, string>;

const NAMES = new Intl.DisplayNames(["en"], { type: "region" });

/** The flag for an ISO 3166-1 alpha-2 code; the code itself when there is no icon for it; nothing without a code. */
export function CountryFlag({ code }: { code: string | null }) {
  if (!code) return null;
  const name = NAMES.of(code) ?? code;
  const icon = FLAGS[`${DIR}/${code}.svg`];
  return icon ? <img className="flag" src={icon} alt={name} title={name} draggable={false} />
              : <span className="flag-code" title={name}>{code}</span>;
}
