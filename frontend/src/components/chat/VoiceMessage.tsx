import React, { useRef, useState } from 'react';
import { Pause, Play, Mic } from 'lucide-react';

/** Voice note player used in chat bubbles. */
export const VoiceMessage: React.FC<{ url: string; isSystem: boolean }> = ({ url, isSystem }) => {
    const audioRef = useRef<HTMLAudioElement>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [progress, setProgress] = useState(0);
    const [duration, setDuration] = useState(0);
    const [currentTime, setCurrentTime] = useState(0);

    const togglePlay = () => {
        if (audioRef.current) {
            if (isPlaying) {
                audioRef.current.pause();
            } else {
                audioRef.current.play();
            }
            setIsPlaying(!isPlaying);
        }
    };

    const handleTimeUpdate = () => {
        if (audioRef.current) {
            setCurrentTime(audioRef.current.currentTime);
            setProgress((audioRef.current.currentTime / audioRef.current.duration) * 100);
        }
    };

    const handleLoadedMetadata = () => {
        if (audioRef.current) {
            setDuration(audioRef.current.duration);
        }
    };

    const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
        const seekTime = (parseFloat(e.target.value) / 100) * duration;
        if (audioRef.current) {
            audioRef.current.currentTime = seekTime;
            setProgress(parseFloat(e.target.value));
        }
    };

    const formatTime = (time: number) => {
        if (!Number.isFinite(time)) return '0:00';
        const mins = Math.floor(time / 60);
        const secs = Math.floor(time % 60);
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    };

    return (
        <div className={`flex items-center gap-3 p-2 rounded-xl min-w-[200px] sm:min-w-[280px] ${isSystem ? 'bg-wa-teal/10' : 'bg-gray-50'}`}>
            <audio
                ref={audioRef}
                src={url}
                preload="metadata"
                onTimeUpdate={handleTimeUpdate}
                onLoadedMetadata={handleLoadedMetadata}
                onEnded={() => setIsPlaying(false)}
            />

            <button
                onClick={togglePlay}
                className="w-10 h-10 rounded-full flex items-center justify-center transition-all bg-wa-teal text-white hover:scale-105 shadow-sm"
            >
                {isPlaying ? <Pause size={20} fill="currentColor" /> : <Play size={20} className="ml-0.5" fill="currentColor" />}
            </button>

            <div className="flex-1 flex flex-col gap-1">
                <div className="relative w-full h-1 bg-gray-200 rounded-full overflow-hidden group">
                    <input
                        type="range"
                        min="0"
                        max="100"
                        value={progress || 0}
                        onChange={handleSeek}
                        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                    />
                    <div className="h-full bg-wa-teal rounded-full relative" style={{ width: `${progress}%` }}>
                        <div className="absolute right-0 top-1/2 -translate-y-1/2 w-2 h-2 bg-wa-teal rounded-full shadow-md scale-0 group-hover:scale-100 transition-transform"></div>
                    </div>
                </div>
                <div className="flex justify-between items-center text-[10px] font-bold text-gray-400">
                    <span>{formatTime(currentTime)}</span>
                    <span>{formatTime(duration)}</span>
                </div>
            </div>

            <div className="flex flex-col items-center justify-center opacity-40">
                <Mic size={14} className={isSystem ? 'text-wa-teal' : 'text-gray-400'} />
            </div>
        </div>
    );
};
