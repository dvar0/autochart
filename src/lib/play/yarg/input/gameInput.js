// Ported from YARG.Core Input/GameInput.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

// The C# struct is an explicit-layout union: Integer (int32), Axis (float32) and Button (bool, one
// byte) all live at offset 12. Reading the "wrong" member reinterprets the same bytes, so the value
// is kept as the raw 4 bytes and the three views read them back exactly like C# does:
//   - integer: the int32
//   - axis: the float32 with the same bits
//   - button: the byte at offset 12 (the low byte of the little-endian value) is != 0
// Example: an axis input of 1.0f has bits 0x3F800000, so its low byte is 0 and `.button` is false.
//
// GameInput is a readonly struct: instances are immutable here too.

const _view = new DataView(new ArrayBuffer(4));

export class GameInput {
    // Constructor takes the raw int32 payload (C#: GameInput(double time, int action, int value)).
    // Use the static factories createInteger / createAxis / createButton for the other overloads.
    constructor(time, action, integer = 0) {
        this.time = time;
        this.action = action | 0;
        this.integer = integer | 0;
    }

    static createInteger(time, action, value) {
        return new GameInput(time, action, value | 0);
    }

    // GameInput(double, int, float)
    static createAxis(time, action, value) {
        _view.setFloat32(0, value, true);
        return new GameInput(time, action, _view.getInt32(0, true));
    }

    // GameInput(double, int, bool). The bool sits in the first byte, the other three stay 0.
    static createButton(time, action, value) {
        return new GameInput(time, action, value ? 1 : 0);
    }

    // Create<TAction>(time, action, value): booleans are buttons, other numbers are axis floats.
    // For integer values use createInteger.
    static create(time, action, value) {
        if (typeof value === "boolean") return GameInput.createButton(time, action, value);
        return GameInput.createAxis(time, action, value);
    }

    get axis() {
        _view.setInt32(0, this.integer, true);
        return _view.getFloat32(0, true);
    }

    get button() {
        _view.setInt32(0, this.integer, true);
        return _view.getUint8(0) !== 0;
    }

    // GetAction<TAction>(): the action as a number (enums are plain numbers here).
    getAction() {
        return this.action;
    }
}
