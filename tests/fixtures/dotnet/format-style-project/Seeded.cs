using System;

namespace FormatStyle;

// One violation of each style rule the editorconfig enforces: IDE0003 (the this.
// qualifier) and IDE0049 (Int32 where the keyword int is configured).
public class Seeded
{
    private int _count;

    public int Read()
    {
        Int32 snapshot = this._count;
        return snapshot;
    }
}
