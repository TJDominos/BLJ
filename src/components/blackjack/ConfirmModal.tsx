import React, { useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useUIStore } from '@/store/uiStore';

interface ConfirmAction {
  title?: string;
  message: string | React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
}

interface ConfirmModalProps {
  action: ConfirmAction;
  onClose: () => void;
}

export function ConfirmModal({ action, onClose }: ConfirmModalProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      await action.onConfirm();
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
      if (useUIStore.getState().confirmAction === action) {
        onClose();
      }
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center pointer-events-auto bg-black/60 backdrop-blur-sm px-4">
      <div className="bg-[#1a120b] border border-[#3a2510] rounded-xl p-6 flex flex-col items-center shadow-[0_10px_40px_rgba(0,0,0,0.8)] max-w-xs w-full relative">
        <button 
          type="button"
          disabled={isSubmitting}
          onClick={onClose}
          className="absolute top-3 right-3 text-white/50 hover:text-white disabled:opacity-40 disabled:pointer-events-none transition-colors p-1"
          aria-label="Close"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
        <h3 className="text-[#eac574] text-lg font-bold mb-4 text-center mt-2">{action.title || 'Confirm Action'}</h3>
        <div className="text-white/80 text-sm mb-6 text-center">{action.message}</div>
        <div className="flex w-full gap-4">
          <button 
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              if (action.onCancel) action.onCancel();
              onClose();
            }}
            className="flex-1 py-3 px-2 rounded-lg bg-white/10 text-white text-xs font-bold uppercase tracking-wider hover:bg-white/20 disabled:opacity-50 disabled:pointer-events-none transition-colors"
          >
            {action.cancelText || 'Cancel'}
          </button>
          <button 
            type="button"
            disabled={isSubmitting}
            onClick={() => void handleConfirm()}
            className="flex-1 py-3 px-2 rounded-lg bg-gradient-to-b from-[#28a19b] to-[#126b6f] text-white text-xs font-bold uppercase tracking-wider hover:from-[#2ebaba] hover:to-[#178287] disabled:opacity-60 disabled:pointer-events-none transition-colors flex items-center justify-center gap-1.5"
          >
            {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : (action.confirmText || 'Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
