export interface IdGenerator {
  // A new workspace id for a workspace in this folder, none of `taken` either.
  next(projectPath: string, taken?: ReadonlySet<string>): Promise<string>;
}
