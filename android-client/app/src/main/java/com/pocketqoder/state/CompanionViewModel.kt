package com.pocketqoder.state

import android.app.Application
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.CreationExtras
import com.pocketqoder.model.CompanionState
import com.pocketqoder.model.PairingConfig
import com.pocketqoder.net.CompanionRepository
import com.pocketqoder.net.OkHttpWsTransport
import com.pocketqoder.net.UiEffect
import com.pocketqoder.pairing.EncryptedPairingStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

class CompanionViewModel(
    private val repository: CompanionRepository,
    private val ownedScope: CoroutineScope? = null,
) : ViewModel() {

    val uiState: StateFlow<CompanionState> = repository.uiState
    val effects: SharedFlow<UiEffect> = repository.effects

    val isModalVisible: Boolean get() = repository.isModalVisible

    fun start() = repository.start()
    fun pair(config: PairingConfig) = repository.pair(config)
    fun unpair() = repository.unpair()
    fun setHostForeground(foreground: Boolean) = repository.setHostForeground(foreground)
    fun setScannerActive(active: Boolean) = repository.setScannerActive(active)
    fun onModalVisibility(visible: Boolean) = repository.onModalVisibility(visible)
    fun onUserInteraction() = repository.onUserInteraction()
    fun onProcessForeground() = repository.onProcessForeground()
    fun onProcessBackground() = repository.onProcessBackground()
    fun updateBattery(percent: Int, temperatureC: Float) = repository.updateBattery(percent, temperatureC)

    fun onDecision(requestId: String, approve: Boolean, allowForSession: Boolean, interrupt: Boolean) =
        repository.onDecision(requestId, approve, allowForSession, interrupt)

    fun onAnswers(requestId: String, answers: Map<String, String>) =
        repository.onAnswers(requestId, answers)

    fun onInterrupt(sessionId: String) = repository.onInterrupt(sessionId)

    override fun onCleared() {
        repository.close()
        ownedScope?.cancel()
        super.onCleared()
    }

    companion object {
        fun factory(application: Application): ViewModelProvider.Factory =
            object : ViewModelProvider.Factory {
                override fun <T : ViewModel> create(
                    modelClass: Class<T>,
                    extras: CreationExtras,
                ): T {
                    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
                    val repository = CompanionRepository(
                        scope = scope,
                        pairingStore = EncryptedPairingStore.create(application),
                        transport = OkHttpWsTransport(),
                    )
                    @Suppress("UNCHECKED_CAST")
                    return CompanionViewModel(repository, scope) as T
                }
            }
    }
}
