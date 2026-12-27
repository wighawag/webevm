// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IMissing {
    function ping() external returns (uint256);
    function poke() external;
}

contract Vault {
    error NotEnough(address who, uint256 wanted, uint256 available);

    mapping(address => uint256) public balances;
    uint256[] public items;

    function take(uint256 amount) external {
        _check(amount);
        balances[msg.sender] -= amount;
    }

    function _check(uint256 amount) internal pure {
        require(amount < 100, "Vault: too much");
    }

    function spend(uint256 amount) external view {
        if (balances[msg.sender] < amount) {
            revert NotEnough(msg.sender, amount, balances[msg.sender]);
        }
    }

    function item(uint256 i) external view returns (uint256) {
        return items[i];
    }

    function silent(bool ok) external pure {
        require(ok);
    }

    function burn() external {
        while (true) {
            items.push(1);
        }
    }
}

contract Game {
    Vault public immutable vault;
    uint256 public plays;

    constructor(Vault _vault) {
        vault = _vault;
    }

    function nestedRequire(uint256 amount) external {
        plays++;
        vault.take(amount);
    }

    function customError(uint256 amount) external {
        plays++;
        vault.spend(amount);
    }

    function panic(uint256 i) external {
        plays++;
        vault.item(i);
    }

    function noAnswer(address target) external {
        plays++;
        IMissing(target).ping();
    }

    function noContract(address target) external {
        plays++;
        IMissing(target).poke();
    }

    function silent() external {
        plays++;
        vault.silent(false);
    }

    function wrongSelector() external {
        plays++;
        IMissing(address(vault)).ping();
    }

    function outOfGas() external {
        plays++;
        vault.burn{gas: 60000}();
    }

    /// The failure of the vault is caught, and the one that ends it is its own.
    function caught() external {
        plays++;
        try vault.silent(false) {} catch {
            plays = 0;
        }
        require(plays == 7);
    }

    function create() external {
        plays++;
        new Broken(plays);
    }

    function fine() external {
        plays++;
    }
}

contract Broken {
    uint256 public kept;

    constructor(uint256 value) {
        kept = value;
        require(value == 0, "Broken: not zero");
    }
}

contract Proxy {
    address private immutable to;

    constructor(address _to) {
        to = _to;
    }

    fallback() external payable {
        address target = to;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
