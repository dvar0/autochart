// Ported from YARG.Core IO/TextReader/YARGTextContainer.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// The C# struct is generic over the character type (byte, char, int). Here the data is a typed
// array (Uint8Array, Uint16Array or Int32Array) and `encoding` is "utf8" | "utf16" | "utf32" | "latin1".
// Out-of-range reads return 0 where C# reads whatever sits behind the buffer.

export class YARGTextContainer {
    constructor(data, encoding) {
        this._data = data;
        this.length = data.length;
        this.position = 0;
        this.encoding = encoding;
        this.strictUtf8 = encoding === "utf8";
    }

    // Get(): current character
    get() {
        return this._data[this.position] ?? 0;
    }

    // this[index]
    at(index) {
        return this._data[this.position + index] ?? 0;
    }

    // GetCurrentCharacter() throws at the end
    getCurrentCharacter() {
        if (this.position >= this.length) throw new Error("InvalidOperationException");
        return this._data[this.position];
    }

    // At(index) (absolute check, throws)
    atChecked(index) {
        const pos = this.position + index;
        if (pos < 0 || pos >= this.length) throw new Error("InvalidOperationException");
        return this._data[pos];
    }

    isAtEnd() {
        return this.position >= this.length;
    }

    // GetSpanOfRemainder().IndexOf(value)
    indexOfInRemainder(value) {
        const data = this._data;
        for (let i = this.position; i < this.length; i++) {
            if (data[i] === value) return i - this.position;
        }
        return -1;
    }

    getBuffer() {
        return this._data;
    }
}
