// The machine's one virtual microphone: a dictation and a call both play into it, so whichever
// comes first holds it until it ends.
export class MicSlot {
  private taken = false;

  take(): boolean {
    if (this.taken) return false;
    this.taken = true;
    return true;
  }

  release(): void {
    this.taken = false;
  }
}
