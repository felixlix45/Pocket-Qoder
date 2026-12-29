package com.pocketqoder.net

sealed interface UiEffect {
    data object NewApprovalAlert : UiEffect
    data class DecisionConfirmed(val approve: Boolean) : UiEffect
    data object InterruptSent : UiEffect
    data object ActionFailed : UiEffect
}
