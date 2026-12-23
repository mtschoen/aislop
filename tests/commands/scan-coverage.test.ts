import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderCoverageNotice } from "../../src/commands/scan-coverage.js";
import { renderHeader } from "../../src/ui/header.js";
import { createSymbols } from "../../src/ui/symbols.js";
import { createTheme } from "../../src/ui/theme.js";
import type { ProjectInfo } from "../../src/utils/discover.js";

const { createSymbols: createActualSymbols } =
	await vi.importActual<typeof import("../../src/ui/symbols.js")>("../../src/ui/symbols.js");
const { createTheme: createActualTheme } =
	await vi.importActual<typeof import("../../src/ui/theme.js")>("../../src/ui/theme.js");
const createPlainSymbols = () => createActualSymbols({ plain: true });
const plainTheme = createActualTheme({ color: "none" });

const renderHeaderMock = vi.mocked(renderHeader);
const createSymbolsMock = vi.mocked(createSymbols);
const createThemeMock = vi.mocked(createTheme);

vi.mock("../../src/ui/header.js", () => ({
	renderHeader: vi.fn(),
}));

vi.mock("../../src/ui/symbols.js", () => ({
	createSymbols: vi.fn(),
}));

vi.mock("../../src/ui/theme.js", () => ({
	createTheme: vi.fn(),
}));

beforeEach(() => {
	renderHeaderMock.mockReset().mockReturnValue("HEADER");
	createSymbolsMock.mockReset().mockReturnValue(createPlainSymbols());
	createThemeMock.mockReset().mockReturnValue(plainTheme);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderCoverageNotice", () => {
	const projectInfo: ProjectInfo = {
		rootDirectory: "/repo",
		frameworks: [],
		installedTools: {},
		projectName: "repo",
		sourceFileCount: 42,
		languages: ["typescript", "python"],
		coverage: {
			supportedFiles: 2,
			unsupportedFiles: 0,
			dominantUnsupported: null,
			scoreable: true,
		},
	};

	it("omits header when includeHeader is false", () => {
		const out = renderCoverageNotice(projectInfo, false);
		expect(renderHeaderMock).not.toHaveBeenCalled();
		expect(createThemeMock).toHaveBeenCalled();
		expect(createSymbolsMock).toHaveBeenCalled();
		expect(out).toContain("This repository is mostly an unsupported language");
		expect(out.startsWith("  ")).toBe(true);
	});

	it("includes header and status message when includeHeader is true", () => {
		const out = renderCoverageNotice(projectInfo, true);
		expect(renderHeaderMock).toHaveBeenCalledWith(
			{
				version: expect.any(String),
				command: "Scan result",
				context: ["repo", "typescript", "42 files"],
				brand: true,
			},
			expect.any(Object),
		);
		expect(out).toContain("HEADER");
		expect(out).toContain("This repository is mostly an unsupported language");
		expect(out).toContain("aislop analyzed only 2 supported files");
	});
});
