/**
PixelUnion: test helper for the invariant specs. Lists what a class can be asked to do, the way
a caller sees it: the methods on the prototype chain and the function-valued properties of an
instance (`watchDir = watch` is one), and says which of them a subclass has replaced.
*/
const functionNames = (target: object, stop: object) => {
  const names = new Set<string>();
  for (let proto = target; proto && proto !== stop; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
      if (typeof descriptor.value === 'function') {
        names.add(name);
      }
    }
  }
  return names;
};

export const membersOf = (instance: object): Set<string> => {
  const names = functionNames(Object.getPrototypeOf(instance), Object.prototype);
  for (const name of Object.getOwnPropertyNames(instance)) {
    if (typeof (instance as Record<string, unknown>)[name] === 'function') {
      names.add(name);
    }
  }
  return names;
};

/** Members of `base` that `derived` does not replace with something of its own. */
export const notOverridden = (base: object, derived: object): string[] => {
  const baseProto = Object.getPrototypeOf(base);
  const derivedProto = Object.getPrototypeOf(derived);
  return [...membersOf(base)]
    .filter((name) => {
      const own = Object.prototype.hasOwnProperty.call(derived, name);
      if (own) {
        // An instance property: replaced when it is not the very function the base class set.
        return (derived as Record<string, unknown>)[name] === (base as Record<string, unknown>)[name];
      }
      // A method: replaced when the derived class (or one between) defines it itself.
      for (let proto = derivedProto; proto && proto !== baseProto; proto = Object.getPrototypeOf(proto)) {
        if (Object.prototype.hasOwnProperty.call(proto, name)) {
          return false;
        }
      }
      return true;
    })
    .sort();
};
