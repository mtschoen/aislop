/**
 * Whether the Visual C++ MSBuild targets (Microsoft.Cpp.*.targets) exist on
 * this host. They ship only with Visual Studio's C++ workload, so a
 * non-Windows host never has them. A Windows host is assumed to have them: one
 * that lacks the workload keeps today's behavior, where jb cannot load a
 * .vcxproj and the inspection fails closed.
 */
export type VisualCppTargetsProbe = () => boolean;

export const visualCppTargetsAvailable: VisualCppTargetsProbe = () => process.platform === "win32";
