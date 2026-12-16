/** The interpreter behind a versioned executable name, such as `python3.12`,
 *  `python3.13t`, `node22`, or `ruby3.2`. Other names are returned unchanged. */
export function interpreterFamily(name: string): string {
  return name.replace(/^(python|node|ruby|perl|php|lua|tclsh|wish)\d+(?:\.\d+)*t?$/, "$1")
}
