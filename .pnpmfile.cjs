// tevm is a comparison backend in the private packages/benchmarks. Its packages
// ask for `@ethereumjs/*` `^10.0.0` but do not build against 10.2, which removed
// `EOFContainer` from `@ethereumjs/evm`. So tevm, and the 10.1 packages it pulls
// in, stay on 10.1 here, while webevm runs on 10.2.
//
// This only shapes this workspace's install. Nothing published is affected.
// Remove it when a tevm release supports 10.2.
const keepOn10_1 = (pkg) => {
	for (const [name, range] of Object.entries(pkg.dependencies ?? {}))
		if (name.startsWith('@ethereumjs/') && /^\^10\.[01]\./.test(range))
			pkg.dependencies[name] = '~10.1.2';
};

module.exports = {
	hooks: {
		readPackage(pkg) {
			const tevm = /^(tevm$|@tevm\/|@evmts\/)/.test(pkg.name ?? '');
			const ethereumjs10_1 =
				(pkg.name ?? '').startsWith('@ethereumjs/') &&
				/^10\.[01]\./.test(pkg.version ?? '');
			if (tevm || ethereumjs10_1) keepOn10_1(pkg);
			return pkg;
		},
	},
};
