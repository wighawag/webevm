// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library Maths {
    function twice(uint256 x) internal pure returns (uint256 y) {
        y = x * 2; // twice
    }
}

contract Store {
    enum Phase { Idle, Commit, Reveal }
    struct Piece { uint64 square; uint8 kind; address owner; bool alive; }

    uint256 public total = 7;
    uint64 public small = 11;
    Phase public phase = Phase.Commit;
    address public admin;
    string public title = "hello";
    mapping(uint256 => Piece) public pieces;
    uint256[] public list;

    error Bad(uint256 at, address who);

    modifier only(uint256 limit) {
        uint256 doubled = limit * 2; // only 1
        require(doubled > 0, "limit"); // only 2
        _;
    }

    constructor(uint64 start) {
        uint256 seed = uint256(start) + 1;
        total = seed; // constructor
        admin = msg.sender;
        pieces[5] = Piece(77, 3, msg.sender, true);
        list.push(100);
        list.push(200);
    }

    function _abs(int256 a) private pure returns (int256) {
        return a < 0 ? -a : a;
    }

    function _walk(int256 dx, int256 dy) internal pure returns (int256 sum, bool far) {
        int256 ax = _abs(dx);
        int256 ay = _abs(dy); // walk 1
        sum = ax + ay; // walk 2
        far = sum > 5; // walk 3
        if (far) {
            int256 inner = sum * 10;
            sum = inner; // walk 4
        }
    }

    function _mark(Piece storage stored, uint64 square) internal {
        uint64 before = stored.square;
        stored.square = square; // mark 1
        Phase next = Phase.Reveal;
        phase = next; // mark 2
    }

    function run(uint256 n, int64 delta, address who, uint256[] calldata xs, string memory note)
        external
        only(n)
        returns (uint256 result)
    {
        Piece memory piece = pieces[5]; // run 1
        uint256 sum;
        for (uint256 i = 0; i < xs.length; i++) {
            sum += xs[i];
        }
        uint8 low = 200; // run 2
        unchecked { low += 100; }
        (int256 distance, bool far) = _walk(delta, 4); // run 3
        _mark(pieces[5], uint64(n));
        total = Maths.twice(sum); // run 4
        uint256[] memory copy = new uint256[](2);
        copy[1] = 9;
        result = uint256(distance) + total + bytes(note).length + copy[1]; // run 5
        if (far) revert Bad(result, who); // run 6
        piece.alive = false;
    }
}
