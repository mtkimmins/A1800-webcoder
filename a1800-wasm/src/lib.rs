use wasm_bindgen::prelude::*;
use a1800_codec::{A1800Decoder, A1800Encoder};

// Encode 16 kHz mono 16-bit PCM into a .a18 byte stream.
// Proven in LTSDM-modder (#18): 320 samples per frame, partial last frame
// dropped via chunks_exact, 6-byte header (frame-data byte count as u32 LE,
// then 16000 as u16 LE), 40-byte frames at 16 kbps.
#[wasm_bindgen]
pub fn encode_pcm(pcm: &[i16]) -> Vec<u8> {
    let mut encoder = A1800Encoder::new(16000).unwrap();
    let frame_words = encoder.encoded_frame_size();
    let frame_bytes = frame_words * 2;
    let num_frames = pcm.len() / 320;

    let mut output: Vec<u8> = Vec::new();

    output.extend_from_slice(&((num_frames * frame_bytes) as u32).to_le_bytes());
    output.extend_from_slice(&16000u16.to_le_bytes());

    for chunk in pcm.chunks_exact(320) {
        let mut frame_out = vec![0i16; frame_words];
        encoder.encode_frame(chunk, &mut frame_out).unwrap();

        for word in frame_out {
            output.extend_from_slice(&word.to_le_bytes());
        }
    }

    output
}

// Decode a full .a18 byte stream (including its 6-byte header) back to
// 16 kHz mono 16-bit PCM, returned as little-endian PCM bytes so JS can
// wrap them straight into a WAV file.
//
// Returns an empty Vec on invalid input (too short, bad bitrate, or a
// frame that fails to decode); the JS side treats an empty result as an
// error instead of silently producing a silent file.
#[wasm_bindgen]
pub fn decode_a18(data: &[u8]) -> Vec<u8> {
    if data.len() < 6 {
        return Vec::new();
    }

    let frame_data_len = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let bitrate = u16::from_le_bytes([data[4], data[5]]);

    let mut decoder = match A1800Decoder::new(bitrate) {
        Ok(decoder) => decoder,
        Err(_) => return Vec::new(),
    };

    let frame_bytes = decoder.encoded_frame_size() * 2;
    if frame_bytes == 0 {
        return Vec::new();
    }

    let available = data.len() - 6;
    let usable_len = frame_data_len.min(available);
    let num_frames = usable_len / frame_bytes;

    let mut output: Vec<u8> = Vec::with_capacity(num_frames * 320 * 2);

    for frame in data[6..6 + num_frames * frame_bytes].chunks_exact(frame_bytes) {
        let mut words = vec![0i16; frame_bytes / 2];
        for (i, pair) in frame.chunks_exact(2).enumerate() {
            words[i] = i16::from_le_bytes([pair[0], pair[1]]);
        }

        let mut pcm_out = [0i16; 320];
        if decoder.decode_frame(&words, &mut pcm_out).is_err() {
            return Vec::new();
        }

        for sample in pcm_out {
            output.extend_from_slice(&sample.to_le_bytes());
        }
    }

    output
}
