import ts from "typescript";

const HOOK_NAMES = new Set(["afterEach", "afterAll", "beforeEach", "beforeAll", "onTestFinished"]);

const calledName = (call: ts.CallExpression): string => {
	if (ts.isIdentifier(call.expression)) return call.expression.text;
	return ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : "";
};

const isRecursiveRemoval = (node: ts.Node): boolean => {
	if (!ts.isCallExpression(node) || calledName(node) !== "rmSync") return false;
	const options = node.arguments[1];
	if (!options || !ts.isObjectLiteralExpression(options)) return false;
	return options.properties.some(
		(property) =>
			ts.isPropertyAssignment(property) &&
			property.name.getText() === "recursive" &&
			property.initializer.kind === ts.SyntaxKind.TrueKeyword,
	);
};

const isInTeardown = (node: ts.Node): boolean => {
	for (let child = node; child.parent; child = child.parent) {
		const parent = child.parent;
		if (ts.isTryStatement(parent) && parent.finallyBlock === child) return true;
		if (ts.isCallExpression(parent) && HOOK_NAMES.has(calledName(parent))) return true;
	}
	return false;
};

/**
 * Lines holding `rmSync(directory, { recursive: true, ... })` inside a test hook or a
 * `finally` block. Not detected: removal through a named function or an import alias,
 * options held in a variable, and cleanup written inline at the end of a test body.
 */
export const findBlockingRemovals = (fileName: string, text: string): number[] => {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const lines: number[] = [];
	const visit = (node: ts.Node): void => {
		if (isRecursiveRemoval(node) && isInTeardown(node)) {
			lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return lines;
};
