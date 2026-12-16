//! The EVM oracle's `DataForwarded` log, and the record tree the relayer commits to.

use ethers::prelude::*;
use nimiq_hash::{Blake2bHash, Blake2bHasher, HashOutput, Hasher};
use nimiq_utils::merkle::{compute_root_from_hashes, MerklePath};

abigen!(
    ForwarderContract,
    r#"[
        event DataForwarded(address indexed source, bytes data)
    ]"#,
);

/// Builds the `DataForwarded` log filter, scoped to the EVM oracle; the reader sets the range.
///
/// Both scopes are load-bearing. Without the address, any contract could emit a `DataForwarded`
/// naming any `source` and have it committed. Without the topic, the oracle's other logs fail to
/// decode as `DataForwarded` and the whole range query errors.
pub fn forwarded_filter(oracle: Address) -> Filter {
    Filter::new()
        .address(oracle)
        .event(&DataForwardedFilter::abi_signature())
}

/// The record a `DataForwarded` log commits: `source ++ data`, undecoded.
pub fn encode_record(event: &DataForwardedFilter) -> Vec<u8> {
    [event.source.as_bytes(), event.data.as_ref()].concat()
}

/// A record's leaf, `blake2b(blake2b(record))`. The outer hash always takes 32 bytes, so a 64-byte
/// record can never pass as an inner node.
pub fn record_leaf(record: &[u8]) -> Blake2bHash {
    let inner = Blake2bHasher::default().digest(record);
    Blake2bHasher::default().digest(inner.as_bytes())
}

/// The record tree's root: a Nimiq Merkle tree over the leaves in block-then-log order. A single
/// record's root is its leaf; no records have no root.
pub fn record_root(leaves: &[Blake2bHash]) -> Option<Blake2bHash> {
    (!leaves.is_empty()).then(|| compute_root_from_hashes(leaves).into_owned())
}

/// The record tree over leaves that are only ever appended, kept between roots.
///
/// core-rs splits `n` leaves at `ceil(n / 2)`, so a new leaf moves most splits and a root costs
/// `n` hashes whatever earlier roots computed. What is kept is the leaves, so no record is read or
/// hashed twice, and the inner nodes of the last tree built, so its paths cost nothing.
#[derive(Debug, Default)]
pub struct RecordTree {
    leaves: Vec<Blake2bHash>,
    /// How many leaves `nodes` is the tree over.
    built: usize,
    /// That tree's inner nodes in pre-order: a node, its left subtree, then its right.
    nodes: Vec<Blake2bHash>,
}

impl RecordTree {
    pub fn push(&mut self, leaf: Blake2bHash) {
        self.leaves.push(leaf);
    }

    pub fn len(&self) -> usize {
        self.leaves.len()
    }

    pub fn is_empty(&self) -> bool {
        self.leaves.is_empty()
    }

    pub fn leaves(&self) -> &[Blake2bHash] {
        &self.leaves
    }

    /// [`record_root`] over the first `size` leaves.
    pub fn root(&mut self, size: usize) -> Option<Blake2bHash> {
        match size {
            0 => None,
            1 => Some(self.leaves[0].clone()),
            _ => Some(self.build(size)[0].clone()),
        }
    }

    /// The path from leaf `index` to the root over the first `size` leaves, leaf level first: each
    /// sibling, and whether it is the left operand.
    pub fn path_nodes(&mut self, size: usize, index: usize) -> Vec<(Blake2bHash, bool)> {
        assert!(index < size, "no leaf {index} of {size}");
        self.build(size);
        let mut path = Vec::new();
        // The subtree's first leaf, leaf count and position in `nodes`.
        let (mut start, mut len, mut at) = (0, size, 0);
        while len > 1 {
            let left = len.div_ceil(2);
            let (left_at, right_at) = (at + 1, at + left);
            let node = |start: usize, len: usize, at: usize| match len {
                1 => self.leaves[start].clone(),
                _ => self.nodes[at].clone(),
            };
            if index < start + left {
                path.push((node(start + left, len - left, right_at), false));
                (len, at) = (left, left_at);
            } else {
                path.push((node(start, left, left_at), true));
                (start, len, at) = (start + left, len - left, right_at);
            }
        }
        path.reverse();
        path
    }

    /// The inner nodes of the tree over the first `size` leaves, built unless they are kept.
    fn build(&mut self, size: usize) -> &[Blake2bHash] {
        assert!(
            size <= self.leaves.len(),
            "only {} leaves",
            self.leaves.len()
        );
        if self.built != size {
            self.nodes.clear();
            fill(&self.leaves[..size], &mut self.nodes);
            self.built = size;
        }
        &self.nodes
    }
}

/// Appends the inner nodes over `leaves` in pre-order, split as `compute_root_from_hashes` splits:
/// the left half takes the odd leaf. Returns their root.
fn fill(leaves: &[Blake2bHash], nodes: &mut Vec<Blake2bHash>) -> Blake2bHash {
    if leaves.len() == 1 {
        return leaves[0].clone();
    }
    let at = nodes.len();
    nodes.push(Blake2bHash::default());
    let (left, right) = leaves.split_at(leaves.len().div_ceil(2));
    let (l, r) = (fill(left, nodes), fill(right, nodes));
    nodes[at] = Blake2bHasher::default().digest(&[l.as_bytes(), r.as_bytes()].concat());
    nodes[at].clone()
}

impl From<Vec<Blake2bHash>> for RecordTree {
    fn from(leaves: Vec<Blake2bHash>) -> Self {
        RecordTree {
            leaves,
            ..Default::default()
        }
    }
}

/// The path from `leaves[index]` to [`record_root`] as a core-rs `MerklePath`.
pub fn record_path(leaves: &[Blake2bHash], index: usize) -> MerklePath<Blake2bHash> {
    let (hashes, left) = RecordTree::from(leaves.to_vec())
        .path_nodes(leaves.len(), index)
        .into_iter()
        .unzip();
    MerklePath::from_sibling_hashes(hashes, left)
}

/// The burn-direction golden vectors (`vectors-gen/`).
#[cfg(test)]
pub(crate) mod vectors {
    use nimiq_hash::Blake2bHash;
    use serde_json::Value;

    pub fn load() -> Value {
        serde_json::from_str(include_str!("../../tests/vectors/burn-vectors.json")).unwrap()
    }

    pub fn bytes(value: &Value) -> Vec<u8> {
        hex::decode(value.as_str().unwrap().trim_start_matches("0x")).unwrap()
    }

    pub fn hash(value: &Value) -> Blake2bHash {
        Blake2bHash::from(<[u8; 32]>::try_from(bytes(value)).unwrap())
    }

    /// The records, in the order the relayer commits them.
    pub fn records(vectors: &Value) -> Vec<Vec<u8>> {
        let records = vectors["records"].as_array().unwrap();
        records
            .iter()
            .map(|record| bytes(&record["record"]))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{vectors::*, *};

    #[test]
    fn forwarded_filter_is_scoped_to_the_oracle() {
        let oracle = Address::from([9u8; 20]);
        let filter = forwarded_filter(oracle);

        assert_eq!(filter.address, Some(ValueOrArray::Value(oracle)));
        assert_eq!(
            filter.topics[0],
            Some(ethers::types::Topic::Value(Some(
                DataForwardedFilter::signature()
            )))
        );
    }

    #[test]
    fn records_are_the_source_followed_by_the_data() {
        let vectors = load();
        for record in records(&vectors) {
            let (source, data) = record.split_at(20);
            let event = DataForwardedFilter {
                source: Address::from_slice(source),
                data: data.to_vec().into(),
            };
            assert_eq!(encode_record(&event), record);
        }
    }

    #[test]
    fn leaves_agree_with_the_vectors() {
        let vectors = load();
        for entry in vectors["records"].as_array().unwrap() {
            assert_eq!(record_leaf(&bytes(&entry["record"])), hash(&entry["leaf"]));
        }
    }

    #[test]
    fn roots_and_paths_agree_with_the_vectors() {
        let vectors = load();
        let leaves: Vec<_> = records(&vectors).iter().map(|r| record_leaf(r)).collect();
        for tree in vectors["trees"].as_array().unwrap() {
            let size = tree["size"].as_u64().unwrap() as usize;
            let root = hash(&tree["root"]);
            assert_eq!(record_root(&leaves[..size]), Some(root.clone()));

            for (index, nodes) in tree["paths"].as_array().unwrap().iter().enumerate() {
                let (hashes, left) = nodes
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|node| (hash(&node["hash"]), node["left"].as_bool().unwrap()))
                    .unzip();
                let path = record_path(&leaves[..size], index);
                assert_eq!(path, MerklePath::from_sibling_hashes(hashes, left));
                assert_eq!(path.compute_root_from_hash(leaves[index].clone()), root);
            }
        }
    }

    #[test]
    fn no_records_have_no_root() {
        assert_eq!(record_root(&[]), None);
        assert_eq!(RecordTree::default().root(0), None);
    }

    fn leaves(count: u32) -> Vec<Blake2bHash> {
        (0..count).map(|k| record_leaf(&k.to_be_bytes())).collect()
    }

    /// The kept tree's roots and paths are core-rs's, over any prefix in any order.
    #[test]
    fn a_kept_tree_agrees_with_a_tree_built_from_scratch() {
        let all = leaves(300);
        let mut tree = RecordTree::default();
        for (k, leaf) in all.iter().enumerate() {
            tree.push(leaf.clone());
            assert_eq!(tree.root(k + 1), record_root(&all[..=k]));
        }
        for size in [300, 1, 257, 256, 129, 2, 17, 300] {
            assert_eq!(tree.root(size), record_root(&all[..size]));
            let root = record_root(&all[..size]).unwrap();
            for index in [0, size / 3, size / 2, size - 1] {
                let (hashes, left) = tree.path_nodes(size, index).into_iter().unzip();
                let path = MerklePath::from_sibling_hashes(hashes, left);
                assert_eq!(path.compute_root_from_hash(all[index].clone()), root);
            }
        }
    }
}
