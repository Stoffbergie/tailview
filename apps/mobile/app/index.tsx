import {
	createClientId,
	type HostHello,
	type InputEvent,
	JsonFrameSchema,
} from "@tailview/protocol";
import { clockMs } from "@tailview/telemetry";
import { useCallback, useMemo, useRef, useState } from "react";
import {
	Image,
	PanResponder,
	Pressable,
	SafeAreaView,
	StyleSheet,
	Switch,
	Text,
	TextInput,
	View,
} from "react-native";

type Status = "idle" | "connecting" | "connected" | "streaming" | "error";

function send(ws: WebSocket | null, value: unknown): void {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

export default function Screen() {
	const clientId = useMemo(() => createClientId("ios"), []);
	const wsRef = useRef<WebSocket | null>(null);
	const [hostUrl, setHostUrl] = useState("ws://127.0.0.1:4177/session");
	const [status, setStatus] = useState<Status>("idle");
	const [host, setHost] = useState<HostHello | null>(null);
	const [control, setControl] = useState(false);
	const [frame, setFrame] = useState("");
	const [metrics, setMetrics] = useState({
		frames: 0,
		input: 0,
		width: 0,
		height: 0,
	});

	const sendInput = useCallback(
		(event: InputEvent) => {
			if (!control) return;
			setMetrics((current) => ({ ...current, input: current.input + 1 }));
			send(wsRef.current, {
				type: "input",
				clientId,
				event,
				sentAt: clockMs(),
			});
		},
		[clientId, control],
	);

	const pan = useMemo(
		() =>
			PanResponder.create({
				onStartShouldSetPanResponder: () => true,
				onMoveShouldSetPanResponder: () => true,
				onPanResponderGrant: (event) => {
					const { locationX, locationY } = event.nativeEvent;
					const width = Math.max(1, metrics.width);
					const height = Math.max(1, metrics.height);
					sendInput({
						type: "pointer",
						action: "down",
						x: locationX / width,
						y: locationY / height,
						button: "left",
						deltaX: 0,
						deltaY: 0,
						modifiers: [],
					});
				},
				onPanResponderMove: (event) => {
					const { locationX, locationY } = event.nativeEvent;
					const width = Math.max(1, metrics.width);
					const height = Math.max(1, metrics.height);
					sendInput({
						type: "pointer",
						action: "move",
						x: locationX / width,
						y: locationY / height,
						button: "left",
						deltaX: 0,
						deltaY: 0,
						modifiers: [],
					});
				},
				onPanResponderRelease: (event) => {
					const { locationX, locationY } = event.nativeEvent;
					const width = Math.max(1, metrics.width);
					const height = Math.max(1, metrics.height);
					sendInput({
						type: "pointer",
						action: "up",
						x: locationX / width,
						y: locationY / height,
						button: "left",
						deltaX: 0,
						deltaY: 0,
						modifiers: [],
					});
				},
			}),
		[metrics.height, metrics.width, sendInput],
	);

	const connect = () => {
		wsRef.current?.close();
		setStatus("connecting");
		const ws = new WebSocket(hostUrl);
		wsRef.current = ws;
		ws.onopen = () => {
			setStatus("connected");
			send(ws, {
				type: "client-hello",
				clientId,
				transport: "ws-json",
				userAgent: "expo-ios",
			});
		};
		ws.onmessage = (event) => {
			try {
				const raw = JSON.parse(String(event.data));
				if (raw.type === "host-hello") {
					setHost(raw as HostHello);
					setControl(Boolean(raw.controlEnabled));
					return;
				}
				if (raw.type === "frame") {
					const next = JsonFrameSchema.parse(raw);
					setFrame(`data:${next.mime};base64,${next.data}`);
					setMetrics((current) => ({
						...current,
						frames: current.frames + 1,
						width: next.width,
						height: next.height,
					}));
					setStatus("streaming");
					send(ws, {
						type: "frame-ack",
						clientId,
						frameId: next.frameId,
						decodedAt: clockMs(),
						renderedAt: clockMs(),
					});
				}
			} catch {
				setStatus("error");
			}
		};
		ws.onerror = () => setStatus("error");
		ws.onclose = () =>
			setStatus((current) => (current === "error" ? "error" : "idle"));
	};

	return (
		<SafeAreaView style={styles.shell}>
			<View style={styles.header}>
				<View>
					<Text style={styles.title}>Tailview</Text>
					<Text style={styles.subtitle}>{host?.name ?? status}</Text>
				</View>
				<View style={styles.switchRow}>
					<Text style={styles.switchText}>{control ? "Control" : "View"}</Text>
					<Switch value={control} onValueChange={setControl} />
				</View>
			</View>

			<View style={styles.controls}>
				<TextInput
					value={hostUrl}
					onChangeText={setHostUrl}
					autoCapitalize="none"
					autoCorrect={false}
					style={styles.input}
				/>
				<Pressable style={styles.button} onPress={connect}>
					<Text style={styles.buttonText}>Connect</Text>
				</Pressable>
			</View>

			<View style={styles.stage} {...pan.panHandlers}>
				{frame ? (
					<Image
						source={{ uri: frame }}
						resizeMode="contain"
						style={styles.image}
					/>
				) : (
					<Text style={styles.empty}>No frames yet</Text>
				)}
			</View>

			<View style={styles.metrics}>
				<Text style={styles.metric}>Frames {metrics.frames}</Text>
				<Text style={styles.metric}>Input {metrics.input}</Text>
				<Text style={styles.metric}>
					{metrics.width} x {metrics.height}
				</Text>
			</View>
		</SafeAreaView>
	);
}

const styles = StyleSheet.create({
	shell: {
		backgroundColor: "#0f1412",
		flex: 1,
	},
	header: {
		alignItems: "center",
		flexDirection: "row",
		justifyContent: "space-between",
		padding: 16,
	},
	title: {
		color: "#edf4f1",
		fontSize: 24,
		fontWeight: "700",
	},
	subtitle: {
		color: "#9cb0aa",
		marginTop: 2,
	},
	switchRow: {
		alignItems: "center",
		flexDirection: "row",
		gap: 8,
	},
	switchText: {
		color: "#edf4f1",
	},
	controls: {
		flexDirection: "row",
		gap: 8,
		paddingHorizontal: 16,
		paddingBottom: 12,
	},
	input: {
		backgroundColor: "#16211e",
		borderColor: "#36534d",
		borderRadius: 6,
		borderWidth: 1,
		color: "#edf4f1",
		flex: 1,
		height: 42,
		paddingHorizontal: 10,
	},
	button: {
		alignItems: "center",
		backgroundColor: "#1f6f68",
		borderRadius: 6,
		height: 42,
		justifyContent: "center",
		paddingHorizontal: 16,
	},
	buttonText: {
		color: "#edf4f1",
		fontWeight: "700",
	},
	stage: {
		backgroundColor: "#070908",
		flex: 1,
		justifyContent: "center",
		overflow: "hidden",
	},
	image: {
		height: "100%",
		width: "100%",
	},
	empty: {
		color: "#9cb0aa",
		textAlign: "center",
	},
	metrics: {
		flexDirection: "row",
		gap: 14,
		padding: 16,
	},
	metric: {
		color: "#f2aa4c",
		fontVariant: ["tabular-nums"],
	},
});
