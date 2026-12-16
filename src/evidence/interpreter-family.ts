/** The interpreter behind a versioned executable name, such as `python3.12`,
 *  `python3.13t`, `node22`, or `ruby3.2`. Other names are returned unchanged. */
export function interpreterFamily(name: string): string {
  return name
    .replace(/^pypy(?=\d|$)/, "python")
    .replace(/^(python|node|ruby|perl|php|lua|tclsh|wish)\d+(?:\.\d+)*t?$/, "$1")
}

/** Like `interpreterFamily`, also for versioned tools: `pip3.12`, `pytest-3`. */
export function executableFamily(name: string): string {
  return interpreterFamily(name)
    .replace(/^pip3?(?:\.\d+)+$/, "pip3")
    .replace(/^(pytest|py\.test)-\d+(?:\.\d+)*$/, "$1")
}
