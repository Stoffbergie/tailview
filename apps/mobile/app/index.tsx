import {
	createClientId,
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
	const [hostControlAllowed, setHostControlAllowed] = useState(false);
	const [control, setControl] = useState(false);
	const [frame, setFrame] = useState("");
	const [frameSize, setFrameSize] = useState({
		width: 0,
		height: 0,
	});

	const sendInput = useCallback(
		(event: InputEvent) => {
			if (!hostControlAllowed || !control) return;
			send(wsRef.current, {
				type: "input",
				clientId,
				event,
				sentAt: clockMs(),
			});
		},
		[clientId, control, hostControlAllowed],
	);

	const pan = useMemo(
		() =>
			PanResponder.create({
				onStartShouldSetPanResponder: () => true,
				onMoveShouldSetPanResponder: () => true,
				onPanResponderGrant: (event) => {
					const { locationX, locationY } = event.nativeEvent;
					const width = Math.max(1, frameSize.width);
					const height = Math.max(1, frameSize.height);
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
					const width = Math.max(1, frameSize.width);
					const height = Math.max(1, frameSize.height);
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
					const width = Math.max(1, frameSize.width);
					const height = Math.max(1, frameSize.height);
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
		[frameSize.height, frameSize.width, sendInput],
	);

	const connect = () => {
		wsRef.current?.close();
		setStatus("connecting");
		setHostControlAllowed(false);
		setControl(false);
		setFrame("");
		setFrameSize({ width: 0, height: 0 });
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
					const allowed = Boolean(raw.controlEnabled);
					setHostControlAllowed(allowed);
					setControl(allowed);
					return;
				}
				if (raw.type === "frame") {
					const next = JsonFrameSchema.parse(raw);
					setFrame(`data:${next.mime};base64,${next.data}`);
					setFrameSize({
						width: next.width,
						height: next.height,
					});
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
	const statusLabel =
		status === "streaming"
			? "Screen live"
			: status === "connected"
				? "Waiting for screen"
				: status === "connecting"
					? "Connecting"
					: status === "error"
						? "Connection failed"
						: "Not connected";
	const statusDetail =
		status === "idle"
			? "Enter a host URL and connect"
			: status === "error"
				? "Check the host URL or tailnet"
				: "";
	const controlLabel =
		hostControlAllowed && control ? "Control on" : "View only";

	return (
		<SafeAreaView style={styles.shell}>
			<View style={styles.header}>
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
				<Switch
					value={hostControlAllowed && control}
					disabled={!hostControlAllowed}
					onValueChange={setControl}
					trackColor={{ false: "#181818", true: "#1f4f40" }}
					thumbColor={hostControlAllowed && control ? "#b8f4cf" : "#8a8a8a"}
				/>
			</View>

			<View style={styles.stage} {...pan.panHandlers}>
				{frame ? (
					<Image
						source={{ uri: frame }}
						resizeMode="contain"
						style={styles.image}
					/>
				) : (
					<View style={styles.empty}>
						<Text
							style={
								status === "error" ? styles.emptyTitleError : styles.emptyTitle
							}
						>
							{statusLabel}
						</Text>
						{statusDetail ? (
							<Text style={styles.emptySubtitle}>{statusDetail}</Text>
						) : null}
					</View>
				)}
			</View>

			<View style={styles.footer}>
				<Text
					style={
						status === "error" ? styles.statusTextError : styles.statusText
					}
				>
					{statusLabel}
				</Text>
				<Text style={styles.footerText}>{controlLabel}</Text>
			</View>
		</SafeAreaView>
	);
}

const styles = StyleSheet.create({
	shell: {
		backgroundColor: "#000000",
		flex: 1,
	},
	header: {
		alignItems: "center",
		borderBottomColor: "rgba(255,255,255,0.12)",
		borderBottomWidth: 1,
		flexDirection: "row",
		gap: 8,
		paddingHorizontal: 12,
		paddingVertical: 10,
	},
	input: {
		backgroundColor: "transparent",
		borderColor: "rgba(255,255,255,0.14)",
		borderRadius: 6,
		borderWidth: 1,
		color: "#ffffff",
		flex: 1,
		height: 36,
		paddingHorizontal: 10,
	},
	button: {
		alignItems: "center",
		backgroundColor: "transparent",
		borderColor: "rgba(255,255,255,0.14)",
		borderRadius: 6,
		borderWidth: 1,
		height: 36,
		justifyContent: "center",
		paddingHorizontal: 12,
	},
	buttonText: {
		color: "#ffffff",
		fontWeight: "600",
	},
	stage: {
		backgroundColor: "#000000",
		flex: 1,
		justifyContent: "center",
		overflow: "hidden",
	},
	image: {
		height: "100%",
		width: "100%",
	},
	empty: {
		alignItems: "center",
		gap: 4,
		justifyContent: "center",
		padding: 24,
	},
	emptyTitle: {
		color: "#ffffff",
		fontSize: 15,
		fontWeight: "600",
		textAlign: "center",
	},
	emptyTitleError: {
		color: "#fecaca",
		fontSize: 15,
		fontWeight: "600",
		textAlign: "center",
	},
	emptySubtitle: {
		color: "#a3a3a3",
		fontSize: 13,
		textAlign: "center",
	},
	footer: {
		alignItems: "center",
		borderTopColor: "rgba(255,255,255,0.12)",
		borderTopWidth: 1,
		flexDirection: "row",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingVertical: 12,
	},
	statusText: {
		color: "#ffffff",
		fontWeight: "600",
	},
	statusTextError: {
		color: "#fecaca",
		fontWeight: "600",
	},
	footerText: {
		color: "#a3a3a3",
	},
});
