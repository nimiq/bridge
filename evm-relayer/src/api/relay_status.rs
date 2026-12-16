//! The relayer's status: the lock direction's progress, and the burn direction's progress and
//! deep-reorg alarms.

use actix_web::{
    get,
    web::{Data, Json},
};
use nimiq_database::traits::{Database, ReadCursor, ReadTransaction};
use serde_json::{json, Value};

use super::ApiState;
use crate::{
    DeepReorgAlarmTable, EvmBlockCursorTable, EvmFinalityProgressTable, NimiqRelayProgressTable,
};

/// The Nimiq->EVM worker's last check: the height the EVM oracle holds, the newest Nimiq macro
/// height it stores, the headers between them still to submit and the blocks from one stored
/// header to the next, all four null until the worker's first check. The EVM->Nimiq worker's last
/// fully scanned EVM block, and at the last cycle that could read them, its time, the EVM tip, the
/// block the node tagged finalized, the blocks between them, and whether that lag means finality
/// has stalled, each null until a worker sets it. And every deep-reorg alarm the EVM->Nimiq worker
/// raised that an operator has not reconciled, oldest block first.
pub fn get_relay_status_impl(state: &ApiState) -> Result<Value, actix_web::Error> {
    let txn = state.db.read_transaction();
    let mut status = match txn.get(&NimiqRelayProgressTable, &()) {
        Some(progress) => json!({
            "submitted_height": progress.submitted_height,
            "nimiq_macro_height": progress.nimiq_macro_height,
            "backlog": progress.backlog(),
            "header_interval": progress.header_interval,
        }),
        None => json!({
            "submitted_height": null,
            "nimiq_macro_height": null,
            "backlog": null,
            "header_interval": null,
        }),
    };
    status["evm_scanned_block"] = json!(txn.get(&EvmBlockCursorTable, &()));
    let finality = txn.get(&EvmFinalityProgressTable, &());
    status["evm_finality_read_at"] = json!(finality.map(|progress| progress.read_at));
    status["evm_latest_block"] = json!(finality.map(|progress| progress.latest_block));
    status["evm_final_block"] = json!(finality.map(|progress| progress.final_block));
    status["evm_finality_lag"] = json!(finality.map(|progress| progress.lag()));
    status["evm_finality_stalled"] = json!(finality.map(|progress| progress.stalled));
    let alarms: Vec<Value> = txn
        .cursor(&DeepReorgAlarmTable)
        .into_iter_start()
        .map(|(block, alarm)| {
            json!({
                "block": block,
                "processed_hash": format!("0x{}", hex::encode(alarm.processed_hash)),
                "current_hash": format!("0x{}", hex::encode(alarm.current_hash)),
            })
        })
        .collect();
    status["deep_reorg_alarms"] = alarms.into();
    Ok(status)
}

#[get("/relay-status")]
pub async fn get_relay_status(state: Data<ApiState>) -> Result<Json<Value>, actix_web::Error> {
    get_relay_status_impl(&state).map(Json)
}
